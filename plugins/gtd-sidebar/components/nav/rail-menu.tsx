import { useState, useRef, type ComponentProps, type ReactNode } from "react";
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuPortal,
  DropdownMenuSubContent,
} from "@bb-plugins/ui/dropdown-menu";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { OverlayScrollbar } from "../inbox/overlay-scrollbar";

function MenuRows({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // The compact kit already scrolls its sheet and spaces the buttons.
  if (useIsCompactViewport()) return children;
  return (
    <div className="relative">
      <div ref={ref} className="gtd-menu-scroll">
        <div>{children}</div>
      </div>
      <OverlayScrollbar scrollRef={ref} />
    </div>
  );
}

export function RailMenuContent({
  children,
  ...props
}: ComponentProps<typeof DropdownMenuContent>) {
  return (
    <DropdownMenuContent collisionPadding={4} {...props}>
      <MenuRows>{children}</MenuRows>
    </DropdownMenuContent>
  );
}

// The compact sheet renders plain buttons outside Radix's Menu context.
// Expand the same choices inline there and keep desktop flyouts portalled.
export function RailSubMenu({
  label,
  disabled,
  children,
}: {
  label: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const title = (
    <span className="max-w-48 truncate" title={label}>
      {label}
    </span>
  );
  if (useIsCompactViewport())
    return (
      <>
        <DropdownMenuItem
          disabled={disabled}
          aria-expanded={open}
          onSelect={(event) => {
            event.preventDefault();
            setOpen((value) => !value);
          }}
        >
          {title}
        </DropdownMenuItem>
        {open && <div className="pl-4">{children}</div>}
      </>
    );
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={disabled}>{title}</DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent className="gtd-rail-menu" collisionPadding={4}>
          <MenuRows>{children}</MenuRows>
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  );
}
