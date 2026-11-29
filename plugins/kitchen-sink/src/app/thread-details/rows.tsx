import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import {
  useState,
  type ComponentPropsWithRef,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type Ref,
} from "react";
import { CompactButton } from "../components/ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.tsx";
import { useResponsiveOverlayBehavior } from "../components/ui/responsive-overlay.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../components/ui/tooltip.tsx";

/*
 * bb draws the rows themselves (`experimental_ThreadContextCardRow`); these are
 * the menus and buttons the card's rows carry in their `action` slot.
 */

/**
 * An icon button for a card row's `action` slot.
 *
 * Keeps one stable element tree across hover/touch flips so Radix trigger refs
 * never remount, suppresses hover-only tooltips on touch pointers, and enlarges
 * the hit target to 44x44px on coarse pointers at any viewport width.
 */
export function RowActionButton({
  icon,
  label,
  ...props
}: Omit<ComponentPropsWithRef<"button">, "children" | "className"> & {
  icon: string;
  label: string;
}) {
  const { supportsHover } = useResponsiveOverlayBehavior();
  const [tooltipOpen, setTooltipOpen] = useState(false);

  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip
        open={supportsHover ? tooltipOpen : false}
        onOpenChange={(next) => setTooltipOpen(supportsHover ? next : false)}
      >
        <TooltipTrigger asChild>
          <CompactButton
            variant="ghost"
            size="icon-2xs"
            tone="muted"
            aria-label={label}
            {...props}
            className="shrink-0 pointer-coarse:size-11"
          >
            <Icon name={icon} aria-hidden className="size-3.5 pointer-coarse:size-4" />
          </CompactButton>
        </TooltipTrigger>
        {supportsHover && tooltipOpen ? <TooltipContent>{label}</TooltipContent> : null}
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
  const { supportsHover } = useResponsiveOverlayBehavior();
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
        {!supportsHover ? (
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
  ...props
}: Omit<ComponentPropsWithoutRef<typeof DropdownMenuItem>, "className" | "variant"> & {
  icon?: string;
  detail?: ReactNode;
}) {
  return (
    <DropdownMenuItem {...props}>
      {icon ? <Icon name={icon} aria-hidden /> : null}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{children}</span>
        {detail ? (
          <span className="block truncate font-mono text-[11px] text-muted-foreground">
            {detail}
          </span>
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
