import * as React from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";

import { cn } from "./utils";
import "./controls.css";
import { styles } from "./styles";

const Tabs = TabsPrimitive.Root;

/**
 * The list's last input, read by the triggers' ring. Radix focuses a trigger from script on
 * mousedown, and Chromium and Firefox both count that as :focus-visible, so a click drew the
 * keyboard ring. The list records whether its last input was a pointer or a key, and the ring skips
 * pointer focus. The last input always wins: a key pressed in the list, or focus leaving it for
 * elsewhere in the page (so Tab back in reads as the keyboard), restores the ring, and nothing is
 * armed per trigger. Switching windows keeps the record, as the browser keeps its own. The handlers
 * are React props on the list, so they go when it unmounts.
 */
const INPUT = "data-tabs-input";

const TabsList = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.List>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>
>(({ className, onPointerDownCapture, onKeyDownCapture, onBlur, ...props }, ref) => (
  <TabsPrimitive.List
    ref={ref}
    className={cn(
      "inline-flex h-9 w-fit items-center justify-center rounded-lg bg-muted p-[3px] text-muted-foreground",
      className,
    )}
    onPointerDownCapture={(event) => {
      event.currentTarget.setAttribute(INPUT, "pointer");
      onPointerDownCapture?.(event);
    }}
    onKeyDownCapture={(event) => {
      event.currentTarget.setAttribute(INPUT, "keyboard");
      onKeyDownCapture?.(event);
    }}
    onBlur={(event) => {
      if (document.hasFocus() && !event.currentTarget.contains(event.relatedTarget)) {
        event.currentTarget.removeAttribute(INPUT);
      }
      onBlur?.(event);
    }}
    {...props}
  />
));
TabsList.displayName = TabsPrimitive.List.displayName;

const TabsTrigger = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Trigger
    ref={ref}
    className={cn(
      `${styles["hit"]} inline-flex h-[calc(100%-1px)] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-transparent px-2 py-1 text-sm font-medium transition-all outline-none hover:text-foreground focus-visible:not-in-data-[tabs-input=pointer]:border-ring focus-visible:not-in-data-[tabs-input=pointer]:ring-2 focus-visible:not-in-data-[tabs-input=pointer]:ring-ring disabled:pointer-events-none disabled:opacity-50 data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-xs`,
      className,
    )}
    {...props}
  />
));
TabsTrigger.displayName = TabsPrimitive.Trigger.displayName;

const TabsContent = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Content
    ref={ref}
    className={cn("mt-2 text-sm outline-none", className)}
    {...props}
  />
));
TabsContent.displayName = TabsPrimitive.Content.displayName;

export { Tabs, TabsList, TabsTrigger, TabsContent };
