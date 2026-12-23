import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import {
  BorderedButton,
  Button,
  CompactButton,
  borderedButtonVariants,
} from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
import { experimental_useRpcMutation as useRpcMutation } from "@get-bb/plugin-sdk/app";
import { useMemo, type ComponentProps, type ReactNode } from "react";
import type { QueueItem } from "../contract/queue.ts";
import { captainContract } from "../contract/rpc.ts";
import { DISCLOSURE_TOGGLE, TAP, TEXT_ACTION_PRESS } from "./banner-tokens.ts";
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
  holds,
  className,
  ...rest
}: Omit<ComponentProps<typeof CompactButton>, "children" | "variant" | "size" | "type"> & {
  open: boolean;
  /** What More opens besides the rest of the text, such as `2 images`. */
  holds?: string | null;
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
    {open ? "Less" : holds ? `More · ${holds}` : "More"}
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
export type DismissRefusal = { key: string; label: string; reason: string };

type DismissState = {
  sending: ReadonlySet<string>;
  refused: readonly DismissRefusal[];
};

const EMPTY_DISMISS: DismissState = {
  sending: new Set(),
  refused: [],
};
const dismissStore = createKeyedStore<DismissState>(EMPTY_DISMISS);
const refusalTimers = new Map<string, number>();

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

/** Clear in-flight keys and refusal notices between tests. */
export function resetDismissals(): void {
  for (const timer of refusalTimers.values()) window.clearTimeout(timer);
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

/** Keep note links and buttons on the same bordered profile. */
const DISMISS_ACTION = cn(
  BANNER_ACTION,
  "shrink-0 whitespace-nowrap text-muted-foreground hover:text-foreground max-sm:w-full max-sm:justify-center",
);
const NOTE_ACTION = cn(DISMISS_ACTION, "min-w-0 max-w-full text-xs! max-sm:px-1!");
export const NOTE_LINK = cn(
  borderedButtonVariants({ variant: "outline", size: "sm" }),
  NOTE_ACTION,
  "no-underline",
);

export const DismissButton = ({
  onDismiss,
  quiet = false,
  note = false,
  className,
}: {
  onDismiss: () => void;
  /** Borderless, like the ship row's Later and links. */
  quiet?: boolean;
  note?: boolean;
  className?: string;
}) => {
  const Control = note ? BorderedButton : CompactButton;
  return (
    <Control
      type="button"
      size="sm"
      variant={quiet ? "ghost" : "outline"}
      className={cn(note ? NOTE_ACTION : DISMISS_ACTION, className)}
      title="Dismiss — take this off the banner"
      data-captain-dismiss=""
      onClick={onDismiss}
    >
      <Icon name="Check" aria-hidden data-icon="inline-start" className="size-3.5!" />
      <span>Dismiss</span>
    </Control>
  );
};

/** Hide in-flight items across every view, even if a read refreshes during the send. */
export function useDismiss(
  captainId: string,
  items: readonly QueueItem[],
  {
    labelOf,
    refetch,
  }: {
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
  const shown = useMemo(
    () => (state.sending.size ? items.filter((item) => !state.sending.has(item.key)) : items),
    [items, state.sending],
  );
  async function dismiss(item: QueueItem) {
    const { key } = item;
    if (dismissStore.get(captainId).sending.has(key)) return;
    dismissStore.update(captainId, (s) => ({
      sending: new Set(s.sending).add(key),
      refused: s.refused.filter((notice) => notice.key !== key),
    }));
    try {
      await dismissItem.mutate({
        captainId,
        key,
        ...(item.kind === "blocked" ? { threadId: item.threadId } : {}),
      });
    } catch (error) {
      setRefused(captainId, [
        ...dismissStore.get(captainId).refused,
        { key, label: labelOf(item), reason: (error as Error).message },
      ]);
      refetch(readOf(key));
    } finally {
      dismissStore.update(captainId, (s) => {
        const sending = new Set(s.sending);
        sending.delete(key);
        return { ...s, sending };
      });
    }
  }
  return { dismiss, refused: state.refused, shown };
}

const FOOT_BAR = cn("flex min-h-8 min-w-0 gap-1.5 bg-popover px-3 text-xs max-sm:px-2.5");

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
            className={cn(FOOT_BAR, surface.divider, "items-start py-2 text-destructive")}
          >
            <Icon name="AlertTriangle" aria-hidden className="mt-px size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words">{text}</span>
          </output>
        );
      })}
    </>
  );
}
