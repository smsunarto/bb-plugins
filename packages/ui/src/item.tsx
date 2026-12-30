import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";

import "./controls.css";
import { cn } from "./utils";
import { LIST_HOVER_TRANSITION } from "./motion";
import { Separator } from "./separator";

/** `divided` joins its items in one bordered box with a rule between rows; `flush` keeps the
 * rules but drops the box, for rows that run edge to edge in a panel. `asChild` renders the
 * group as the caller's own `ul` or `ol`, which keeps its native list role. */
const itemGroupVariants = cva("group/item-group flex w-full flex-col", {
  variants: {
    variant: {
      default:
        "gap-4 has-data-[size=sm]:gap-2.5 has-data-[size=xs]:gap-2 has-data-[size=row]:gap-0.5",
      divided: "gap-0 overflow-hidden rounded-lg border border-border",
      flush: "gap-0",
    },
  },
  defaultVariants: { variant: "default" },
});

function ItemGroup({
  className,
  variant = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof itemGroupVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : "div";
  return (
    <Comp
      role={asChild ? undefined : "list"}
      data-slot="item-group"
      data-variant={variant}
      className={cn(itemGroupVariants({ variant }), className)}
      {...props}
    />
  );
}

function ItemSeparator({ className, ...props }: React.ComponentProps<typeof Separator>) {
  return (
    <Separator
      data-slot="item-separator"
      orientation="horizontal"
      className={cn("my-2", className)}
      {...props}
    />
  );
}

/** Vega's item. `row` is the kit's dense list or tree row: 28px tall, and a link or button row
 * is 44px in compact layouts or under a coarse pointer. An item rendered as a link or button (`asChild`) hovers with the state colour, and
 * `aria-pressed`, `aria-selected` or `aria-current` marks it selected, which hover keeps. */
const itemVariants = cva(
  `group/item flex w-full flex-wrap items-center rounded-md border text-sm ${LIST_HOVER_TRANSITION} outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring [a]:hover:bg-state-hover [button]:text-left [button]:hover:bg-state-hover [button]:disabled:pointer-events-none [button]:disabled:opacity-50 aria-pressed:bg-state-active aria-selected:bg-state-active aria-[current=page]:bg-state-active aria-[current=true]:bg-state-active aria-pressed:hover:bg-state-active aria-selected:hover:bg-state-active aria-[current=page]:hover:bg-state-active aria-[current=true]:hover:bg-state-active group-data-[variant=divided]/item-group:rounded-none group-data-[variant=divided]/item-group:not-first:border-t-border group-data-[variant=flush]/item-group:rounded-none group-data-[variant=flush]/item-group:not-first:border-t-border`,
  {
    variants: {
      variant: {
        default: "border-transparent",
        outline: "border-border",
        muted: "border-transparent bg-muted/50",
      },
      size: {
        default: "gap-3.5 px-4 py-3.5",
        sm: "gap-2.5 px-3 py-2.5",
        xs: "gap-2 px-2.5 py-2",
        // No side padding: the row's text lines up with the column around it.
        inline: "gap-3 rounded-none border-x-0 px-0 py-1",
        row: "min-h-7 flex-nowrap gap-2 px-2 py-1 max-md:[a]:min-h-11 max-md:[button]:min-h-11 pointer-coarse:[a]:min-h-11 pointer-coarse:[button]:min-h-11",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

function Item({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof itemVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : "div";
  return (
    <Comp
      data-slot="item"
      data-variant={variant}
      data-size={size}
      className={cn(itemVariants({ variant, size }), className)}
      {...props}
    />
  );
}

const itemMediaVariants = cva(
  "flex shrink-0 items-center justify-center gap-2 group-has-data-[slot=item-description]/item:translate-y-0.5 group-has-data-[slot=item-description]/item:self-start [&_svg]:pointer-events-none",
  {
    variants: {
      variant: {
        default: "bg-transparent",
        icon: "[&_svg:not([class*='size-'])]:size-4",
        image:
          "size-10 overflow-hidden rounded-sm group-data-[size=sm]/item:size-8 group-data-[size=xs]/item:size-6 group-data-[size=row]/item:size-5 [&_img]:size-full [&_img]:object-cover",
      },
    },
    defaultVariants: { variant: "default" },
  },
);

function ItemMedia({
  className,
  variant = "default",
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof itemMediaVariants>) {
  return (
    <div
      data-slot="item-media"
      data-variant={variant}
      className={cn(itemMediaVariants({ variant }), className)}
      {...props}
    />
  );
}

function ItemContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="item-content"
      className={cn(
        "peer/item-content flex min-w-0 flex-1 flex-col gap-1 group-data-[size=row]/item:gap-0 group-data-[size=xs]/item:gap-0 peer-data-[slot=item-content]/item-content:flex-none",
        className,
      )}
      {...props}
    />
  );
}

/** Keep icons inline and constrain even an unbroken name to the available width. */
function ItemTitle({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="item-title"
      className={cn(
        "w-fit max-w-full min-w-0 truncate text-sm leading-snug font-medium underline-offset-4 group-data-[size=row]/item:font-normal [&>svg]:me-2 [&>svg]:inline-block [&>svg]:align-[-0.125em]",
        className,
      )}
      {...props}
    />
  );
}

function ItemDescription({ className, ...props }: React.ComponentProps<"p">) {
  return (
    <p
      data-slot="item-description"
      className={cn(
        "line-clamp-2 text-left text-sm leading-normal font-normal text-muted-foreground group-data-[size=row]/item:line-clamp-1 group-data-[size=row]/item:text-xs group-data-[size=xs]/item:text-xs [&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-foreground",
        className,
      )}
      {...props}
    />
  );
}

function ItemActions({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div data-slot="item-actions" className={cn("flex items-center gap-2", className)} {...props} />
  );
}

function ItemHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="item-header"
      className={cn("flex basis-full items-center justify-between gap-2", className)}
      {...props}
    />
  );
}

function ItemFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="item-footer"
      className={cn("flex basis-full items-center justify-between gap-2", className)}
      {...props}
    />
  );
}

export {
  Item,
  ItemMedia,
  ItemContent,
  ItemActions,
  ItemGroup,
  ItemSeparator,
  ItemTitle,
  ItemDescription,
  ItemHeader,
  ItemFooter,
  itemVariants,
};
