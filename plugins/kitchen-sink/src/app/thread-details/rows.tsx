import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import {
  useEffect,
  useRef,
  type ComponentPropsWithRef,
  type ComponentPropsWithoutRef,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
} from "react";
import { toast } from "sonner";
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

const TOUCH_TOOLTIP_HOLD_MS = 450;

interface TouchHoldHandlers {
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  onPointerDown?: (event: PointerEvent<HTMLButtonElement>) => void;
  onPointerUp?: (event: PointerEvent<HTMLButtonElement>) => void;
  onPointerCancel?: (event: PointerEvent<HTMLButtonElement>) => void;
  onPointerLeave?: (event: PointerEvent<HTMLButtonElement>) => void;
}

/** Shows `label` in a toast on touch hold for standalone icon buttons that lack a hover tooltip. */
function useTouchHoldLabel(
  enabled: boolean,
  label: string,
  handlers: TouchHoldHandlers,
): TouchHoldHandlers {
  const holdTimer = useRef<number | null>(null);
  const heldRef = useRef(false);

  useEffect(() => {
    return () => {
      if (holdTimer.current !== null) {
        window.clearTimeout(holdTimer.current);
        holdTimer.current = null;
      }
    };
  }, []);

  if (!enabled) return handlers;

  const cancelTimer = () => {
    if (holdTimer.current !== null) {
      window.clearTimeout(holdTimer.current);
      holdTimer.current = null;
    }
  };

  return {
    onPointerDown: (event) => {
      handlers.onPointerDown?.(event);
      if (event.pointerType === "mouse") return;
      heldRef.current = false;
      cancelTimer();
      holdTimer.current = window.setTimeout(() => {
        holdTimer.current = null;
        heldRef.current = true;
        toast(label);
      }, TOUCH_TOOLTIP_HOLD_MS);
    },
    onPointerUp: (event) => {
      cancelTimer();
      handlers.onPointerUp?.(event);
    },
    onPointerCancel: (event) => {
      cancelTimer();
      heldRef.current = false;
      handlers.onPointerCancel?.(event);
    },
    onPointerLeave: (event) => {
      cancelTimer();
      handlers.onPointerLeave?.(event);
    },
    onClick: (event) => {
      if (heldRef.current) {
        heldRef.current = false;
        event.preventDefault();
        return;
      }
      handlers.onClick?.(event);
    },
  };
}

/**
 * An icon button for a card row's `action` slot.
 *
 * Uses a hover tooltip on fine pointers; on touch/compact layouts, skips the
 * hover-only tooltip, enlarges the hit target to 44x44px, and (for standalone
 * buttons that do not open a sheet) shows the label on touch hold.
 */
export function RowActionButton({
  icon,
  label,
  onClick,
  onPointerDown,
  onPointerUp,
  onPointerCancel,
  onPointerLeave,
  ...props
}: Omit<ComponentPropsWithRef<"button">, "children" | "className"> & {
  icon: string;
  label: string;
}) {
  const { supportsHover } = useResponsiveOverlayBehavior();
  const opensMenu = props["aria-haspopup"] !== undefined;
  const pointerHandlers = useTouchHoldLabel(!supportsHover && !opensMenu, label, {
    onClick,
    onPointerDown,
    onPointerUp,
    onPointerCancel,
    onPointerLeave,
  });

  const button = (
    <CompactButton
      variant="ghost"
      size="icon-2xs"
      tone="muted"
      aria-label={label}
      {...props}
      {...pointerHandlers}
      className="shrink-0 max-md:pointer-coarse:size-11"
    >
      <Icon name={icon} aria-hidden className="size-3.5 max-md:pointer-coarse:size-4" />
    </CompactButton>
  );

  // `props.ref` carries Radix's composed trigger ref, so it must reach the button.
  if (!supportsHover) return button;

  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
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
        {presentation === "drawer" ? (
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
