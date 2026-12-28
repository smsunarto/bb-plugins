import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import type {
  ComponentPropsWithRef,
  ComponentPropsWithoutRef,
  ReactElement,
  ReactNode,
  Ref,
} from "react";
import { CompactButton } from "@bb-plugins/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { useResponsiveOverlayBehavior } from "@bb-plugins/ui/responsive-overlay";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import { TruncateStart } from "@bb-plugins/ui/truncate-start";

/*
 * bb draws the rows themselves (`experimental_ThreadContextCardRow`); these are
 * the menus and buttons the card's rows carry in their `action` slot.
 */

/**
 * An icon button for a card row's `action` slot.
 *
 * Keeps one stable element tree across pointer changes so Radix trigger refs
 * never remount, suppresses hover-only tooltips on coarse pointers, and enlarges
 * to 44x44px only where bb's own rows grow (`max-md:pointer-coarse`); on wider
 * touch screens an invisible 44px hit area surrounds the 20px glyph.
 */
export function RowActionButton({
  icon,
  label,
  busy = false,
  disabled,
  ...props
}: Omit<ComponentPropsWithRef<"button">, "children" | "className"> & {
  /** One of bb's icon names, or a 16px glyph drawn here when bb has none. */
  icon: string | ReactElement;
  label: string;
  /** The action is running: a spinner replaces the icon and the button takes no clicks. */
  busy?: boolean;
}) {
  const isCoarse = usePointerCoarse();

  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <CompactButton
            variant="ghost"
            size="icon-2xs"
            tone="muted"
            aria-label={label}
            aria-busy={busy || undefined}
            disabled={disabled || busy}
            {...props}
            // Tablets keep bb's row height, so the 20px chevron gets a 44px hit area instead.
            className="shrink-0 aria-busy:opacity-100 max-md:pointer-coarse:size-11 md:pointer-coarse:relative md:pointer-coarse:before:absolute md:pointer-coarse:before:-inset-3 md:pointer-coarse:before:content-['']"
          >
            {busy ? (
              <Spinner className="max-md:pointer-coarse:size-4" />
            ) : typeof icon === "string" ? (
              <Icon name={icon} aria-hidden className="size-3.5 max-md:pointer-coarse:size-4" />
            ) : (
              icon
            )}
          </CompactButton>
        </TooltipTrigger>
        {!isCoarse ? <TooltipContent>{label}</TooltipContent> : null}
      </Tooltip>
    </TooltipProvider>
  );
}

/** A card row's `action`: a chevron that opens the row's menu (bottom sheet on compact widths). */
export function RowMenu({
  label,
  triggerRef,
  open,
  onOpenChange,
  children,
}: {
  label: string;
  triggerRef?: Ref<HTMLButtonElement>;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const { presentation } = useResponsiveOverlayBehavior();
  const isCoarse = usePointerCoarse();
  return (
    <DropdownMenu modal={false} open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <RowActionButton icon="ChevronDown" label={label} ref={triggerRef} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        collisionPadding={8}
        mobileTitle={label}
        className="max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height))] min-w-48 max-w-[min(20rem,calc(100vw-1rem))] overflow-y-auto"
      >
        {presentation === "drawer" && isCoarse ? (
          <>
            <DropdownMenuLabel className="text-sm font-medium text-foreground">
              {label}
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
          </>
        ) : null}
        <DropdownMenuGroup>{children}</DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function MenuItem({
  icon,
  children,
  detail,
  truncateDetail = "end",
  ...props
}: Omit<ComponentPropsWithoutRef<typeof DropdownMenuItem>, "className" | "variant"> & {
  icon?: string;
  detail?: string;
  /** Which end of a long detail gives way; paths keep their last folders with `start`. */
  truncateDetail?: "start" | "end";
}) {
  return (
    <DropdownMenuItem {...props}>
      {icon ? <Icon name={icon} aria-hidden /> : null}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{children}</span>
        {detail ? (
          truncateDetail === "start" ? (
            <TruncateStart className="font-mono text-[11px] text-muted-foreground">
              {detail}
            </TruncateStart>
          ) : (
            <span className="block truncate font-mono text-[11px] text-muted-foreground">
              {detail}
            </span>
          )
        ) : null}
      </span>
    </DropdownMenuItem>
  );
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return <DropdownMenuLabel>{children}</DropdownMenuLabel>;
}

export function MenuSeparator() {
  return <DropdownMenuSeparator />;
}

/** A card row's label while it loads; `children` says so to screen readers. */
export function LoadingLabel({ children }: { children: string }) {
  return (
    <span aria-busy="true">
      <Skeleton className="h-3 w-24" />
      <span className="sr-only">{children}</span>
    </span>
  );
}

/** An Info tab value while it loads, as tall as the buttons that take its place. */
export function LoadingValue({ children, className }: { children: string; className: string }) {
  return (
    <span aria-busy="true" className="flex h-5 items-center max-md:pointer-coarse:h-11">
      <Skeleton className={className} />
      <span className="sr-only">{children}</span>
    </span>
  );
}
