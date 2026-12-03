import * as React from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";

import { cn } from "./utils";
import "./controls.css";
import { styles } from "./styles";

const Tabs = TabsPrimitive.Root;

const TabsList = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.List>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.List
    ref={ref}
    className={cn(
      "inline-flex h-9 w-fit items-center justify-center rounded-lg bg-muted p-[3px] text-muted-foreground",
      className,
    )}
    {...props}
  />
));
TabsList.displayName = TabsPrimitive.List.displayName;

/**
 * Radix focuses a trigger from script on a primary mousedown, and Chrome then counts that focus as
 * :focus-visible, so a click drew the keyboard ring. A trigger that takes focus from a primary press
 * is marked until a key or blur, and the ring skips a marked trigger. Only focus that lands from such
 * a press marks it: a middle-click, a Ctrl-click, or a touch the browser cancels for a scroll focuses
 * nothing, and keyboard focus that arrives later keeps its ring.
 */
const POINTER_FOCUS = "data-pointer-focus";

const TabsTrigger = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>
>(
  (
    {
      className,
      onPointerDown,
      onPointerUp,
      onPointerCancel,
      onFocus,
      onKeyDown,
      onBlur,
      ...props
    },
    ref,
  ) => {
    // A primary press waiting for the focus it brings. A mouse focuses before pointerup; a touch tap
    // focuses after it (the compatibility mousedown), so only a mouse press expires on pointerup.
    const pressing = React.useRef(false);
    return (
      <TabsPrimitive.Trigger
        ref={ref}
        className={cn(
          `${styles["hit"]} inline-flex h-[calc(100%-1px)] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-transparent px-2 py-1 text-sm font-medium transition-all outline-none hover:text-foreground focus-visible:not-data-[pointer-focus]:border-ring focus-visible:not-data-[pointer-focus]:ring-2 focus-visible:not-data-[pointer-focus]:ring-ring disabled:pointer-events-none disabled:opacity-50 data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-xs`,
          className,
        )}
        onPointerDown={(event) => {
          pressing.current = event.button === 0 && !event.ctrlKey;
          onPointerDown?.(event);
        }}
        onPointerUp={(event) => {
          if (event.pointerType === "mouse") pressing.current = false;
          onPointerUp?.(event);
        }}
        onPointerCancel={(event) => {
          pressing.current = false;
          onPointerCancel?.(event);
        }}
        onFocus={(event) => {
          if (pressing.current) event.currentTarget.setAttribute(POINTER_FOCUS, "");
          pressing.current = false;
          onFocus?.(event);
        }}
        onKeyDown={(event) => {
          event.currentTarget.removeAttribute(POINTER_FOCUS);
          onKeyDown?.(event);
        }}
        onBlur={(event) => {
          event.currentTarget.removeAttribute(POINTER_FOCUS);
          pressing.current = false;
          onBlur?.(event);
        }}
        {...props}
      />
    );
  },
);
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
