import * as React from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";

import { cn } from "./utils";
import "./controls.css";
import { styles } from "./styles";

const Tabs = TabsPrimitive.Root;

/**
 * How the list's focus arrived, read by the triggers' ring. Radix focuses a trigger from script in
 * its mousedown handler, and Chromium and Firefox both count that as :focus-visible, so a click drew
 * the keyboard ring. The list decides at each focusin: focus that lands on the trigger a mousedown
 * is being dispatched to came from the pointer, and any other focus, Tab or Shift+Tab in or an
 * arrow key included, came from the keyboard. The pending target lives only for that mousedown's
 * dispatch (Radix's focus call is synchronous inside it, for a mouse click and for a tap's
 * compatibility mousedown), so a middle-click, a Ctrl-click, a drag or a two-finger tap, which
 * Radix does not focus, leaves nothing behind. A key pressed in the list also restores the ring,
 * and returning to the window keeps the mode it had. The handlers are React props on the list, so
 * they go when it unmounts.
 */
const INPUT = "data-tabs-input";

const TabsList = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.List>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>
>(
  (
    {
      className,
      onMouseDownCapture,
      onMouseDown,
      onFocusCapture,
      onBlurCapture,
      onKeyDownCapture,
      ...props
    },
    ref,
  ) => {
    const pressed = React.useRef<Element | null>(null);
    const awayFrom = React.useRef<EventTarget | null>(null);
    return (
      <TabsPrimitive.List
        ref={ref}
        className={cn(
          "inline-flex h-9 w-fit items-center justify-center rounded-lg bg-muted p-[3px] text-muted-foreground",
          className,
        )}
        onMouseDownCapture={(event) => {
          pressed.current = (event.target as Element).closest('[role="tab"]');
          onMouseDownCapture?.(event);
        }}
        onMouseDown={(event) => {
          onMouseDown?.(event);
          pressed.current = null;
        }}
        onFocusCapture={(event) => {
          if (awayFrom.current !== event.target) {
            const pointer = pressed.current !== null && pressed.current === event.target;
            event.currentTarget.setAttribute(INPUT, pointer ? "pointer" : "keyboard");
          }
          awayFrom.current = null;
          onFocusCapture?.(event);
        }}
        onBlurCapture={(event) => {
          // Switching windows blurs the tab and focuses it again on return; keep the mode across.
          awayFrom.current = document.hasFocus() ? null : event.target;
          onBlurCapture?.(event);
        }}
        onKeyDownCapture={(event) => {
          event.currentTarget.setAttribute(INPUT, "keyboard");
          onKeyDownCapture?.(event);
        }}
        {...props}
      />
    );
  },
);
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
