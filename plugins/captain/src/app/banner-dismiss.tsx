import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Button, CompactButton, borderedButtonVariants } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
import type { ComponentProps, ReactNode } from "react";
import type { QueueItem } from "../core/queue.ts";
import { TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
import { captainUi, useCaptainUi } from "./captain-ui.ts";
import { useCaptainMutation } from "./rpc-hooks.ts";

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
export type DismissRefusal = { key: string; label: string; reason: string };

/** Says a refusal with the others on show, all of them for as long as the newest. */
function sayRefused(captainId: string, notice: DismissRefusal): void {
  const { refused, refusalTimer } = captainUi.get(captainId);
  window.clearTimeout(refusalTimer);
  captainUi.set(captainId, {
    refused: [...refused, notice],
    refusalTimer: window.setTimeout(
      () => captainUi.set(captainId, { refused: [] }),
      DISMISS_FAILURE_MS,
    ),
  });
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

export const NOTE_LINK = cn(
  borderedButtonVariants({ variant: "outline", size: "sm" }),
  BANNER_ACTION,
  "max-w-full min-w-0 shrink-0 text-xs! whitespace-nowrap text-muted-foreground hover:text-foreground max-sm:w-full max-sm:justify-center max-sm:px-1! no-underline",
);

/** What a click says of itself: how many came in a row at one place, or 0 from the keyboard. */
export type Press = { detail: number };

/** Takes one item off the banner without an answer. Quieter than any answer, wherever it stands. */
export const DismissButton = ({
  of,
  bare = false,
  fits,
  onDismiss,
  className,
  ...rest
}: Pick<ComponentProps<typeof BannerButton>, "className" | "onKeyDown" | "size" | "variant"> & {
  /** The item, in the few words that tell it from the others on show. */
  of: string;
  /** An X, where a lane has no room for the word. */
  bare?: boolean;
  /** Where the word gives way to that X: a class that hides the one, and one that shows the other. */
  fits?: { word: string; cross: string } | undefined;
  onDismiss: (press: Press) => void;
}) => (
  <BannerButton
    action
    tone="muted"
    className={cn("px-2.5 text-xs", className)}
    aria-label={`Dismiss ${of}`}
    title={bare || fits ? "Dismiss" : "Take this off the banner"}
    data-captain-dismiss=""
    onClick={onDismiss}
    {...rest}
  >
    {bare || fits ? <Icon name="X" aria-hidden className={cn("size-3.5!", fits?.cross)} /> : null}
    {bare ? null : fits ? <span className={fits.word}>Dismiss</span> : "Dismiss"}
  </BannerButton>
);

/** Takes an item off every view at once. It stays off while reads refresh, unless the server refuses. */
export function useDismiss(
  captainId: string,
  {
    labelOf,
    refetch,
  }: {
    labelOf: (item: QueueItem) => string;
    /** Read one of the banner's reads again. */
    refetch: (read: ItemRead) => void;
  },
) {
  const dismissItem = useCaptainMutation("dismiss", ({ key }, cache) => {
    const drop = <T extends QueueItem, C extends { items: T[] }>(c: C) => ({
      ...c,
      items: c.items.filter((item) => item.key !== key),
    });
    const read = readOf(key);
    if (read === "asks") cache.update("asks", { captainId }, drop);
    else if (read === "crew") cache.update("crew", { captainId }, drop);
    else cache.update("notes", { captainId }, drop);
  });
  const refused = useCaptainUi(captainId, "refused");
  async function dismiss(item: QueueItem) {
    const { key } = item;
    if (dismissItem.pendingInputs.some((sent) => sent.key === key)) return;
    const ui = captainUi.get(captainId);
    captainUi.set(captainId, {
      dismissed: new Set(ui.dismissed).add(key),
      refused: ui.refused.filter((notice) => notice.key !== key),
    });
    try {
      await dismissItem.mutate({
        captainId,
        key,
        ...(item.kind === "blocked" ? { threadId: item.threadId } : {}),
      });
    } catch (error) {
      const dismissed = new Set(captainUi.get(captainId).dismissed);
      dismissed.delete(key);
      captainUi.set(captainId, { dismissed });
      sayRefused(captainId, { key, label: labelOf(item), reason: (error as Error).message });
      refetch(readOf(key));
    }
  }
  return { dismiss, refused };
}

export const FOOT_BAR = cn(
  // The list above it scrolls; a message never gives up a line.
  "flex min-h-8 min-w-0 shrink-0 gap-1.5 bg-popover px-3 text-xs max-sm:px-2.5",
);

export function DismissRefusalBar({ refused }: { refused: readonly DismissRefusal[] }) {
  if (!refused.length) return null;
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
            className={cn(FOOT_BAR, surface.divider, "items-start py-2 text-destructive-text")}
          >
            <Icon name="AlertTriangle" aria-hidden className="mt-px size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words">{text}</span>
          </output>
        );
      })}
    </>
  );
}
