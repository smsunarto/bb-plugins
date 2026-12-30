import type { ComponentPropsWithoutRef, KeyboardEvent } from "react";
import {
  ContextMenuContent,
  ContextMenuPortal,
  ContextMenuSeparator,
  ContextMenuSubContent,
} from "@bb-plugins/ui/context-menu";
import { cn } from "@bb-plugins/ui/utils";

/**
 * The one material every desktop right-click menu draws on, thread rows and
 * project headers alike, so opening one after the other shows the same
 * surface: translucent, blurred, 15px corners, rimmed in the theme's border.
 */
export function MenuSurface({
  children,
  ...props
}: Omit<ComponentPropsWithoutRef<typeof ContextMenuContent>, "className" | "style">) {
  return (
    <ContextMenuContent
      {...props}
      // In a window too short for the menu, the material scrolls inside
      // the space Radix reports, so the last actions stay reachable. The
      // material's shadow draws outside the content box, so nothing clips it.
      className={cn(
        MENU_CONTENT_CLASS,
        "flex max-h-[var(--radix-context-menu-content-available-height)] flex-col overflow-visible",
      )}
      style={MENU_CONTENT_RESET_STYLE}
    >
      {/* The width that cuts a long detail line, such as a blocked thread's reason. The
          theme sets the content box's own max-width, so the cap is here. */}
      <div className={cn(MENU_MATERIAL_CLASS, "min-h-0 max-w-72 overflow-y-auto")}>{children}</div>
    </ContextMenuContent>
  );
}

/**
 * A submenu on the same material, for a thread action's choice list (a
 * plugin's Notifications levels, say). It hangs off its trigger row the way
 * bb's own thread menu opens one, portaled so the parent's scroll never
 * clips it.
 */
export function MenuSubSurface({
  children,
  ...props
}: Omit<ComponentPropsWithoutRef<typeof ContextMenuSubContent>, "className" | "style">) {
  return (
    <ContextMenuPortal>
      <ContextMenuSubContent
        sideOffset={6}
        alignOffset={-5}
        {...props}
        className={cn(
          MENU_CONTENT_CLASS,
          "max-h-[min(24rem,var(--radix-context-menu-content-available-height,calc(100dvh-2rem)))] overflow-y-auto overscroll-contain",
        )}
        style={MENU_CONTENT_RESET_STYLE}
      >
        <div className={MENU_MATERIAL_CLASS}>{children}</div>
      </ContextMenuSubContent>
    </ContextMenuPortal>
  );
}

/**
 * The rule between two groups of a right-click menu: a hairline as wide as
 * the items' highlight, so the two share their edges. The theme draws
 * context-menu separators 1px thick and inset 8px; like the surface's resets
 * below, the inline style outranks that selector. A sub-pixel border snaps to
 * one device pixel, where a sub-pixel box could round away.
 */
export function MenuSeparator() {
  return <ContextMenuSeparator style={MENU_SEPARATOR_STYLE} />;
}

const MENU_SEPARATOR_STYLE = {
  height: 0,
  margin: "4px 0",
  background: "none",
  borderTop: "0.5px solid var(--border)",
} as const;

const MENU_CONTENT_CLASS = "min-w-44";
// The theme paints context-menu content as an opaque, bordered 15px card.
// Inline resets outrank that selector so the blurred layer below is the only
// surface, with the theme's geometry on it.
const MENU_CONTENT_RESET_STYLE = {
  padding: 0,
  border: 0,
  background: "transparent",
  boxShadow: "none",
  animation: "none",
  transition: "none",
} as const;
export const MENU_MATERIAL_CLASS = cn(
  "rounded-[15px] p-1",
  // Translucent on purpose: the blurred sidebar shows through. A one-item
  // menu is too short for the blur to hide the rows behind it, so the ground
  // stays mostly opaque.
  "bg-popover/85 backdrop-blur-xl backdrop-saturate-150",
  // A 1px inner rim in the theme's border tone lifts the edge off the blur.
  // Elevation is bb's --shadow-md, as on bb's own context menus.
  "shadow-[inset_0_0_0_1px_var(--border),var(--shadow-md)]",
);

/**
 * Opens the right-click menu around the focused element on Shift+F10 or the
 * Menu key. macOS has no keyboard path to a context menu, so without this the
 * actions that live only there (pin, rename, move a project) are pointer-only.
 * The synthetic event reaches the Radix trigger the way a right-click does,
 * placed just inside the element's lower-left corner.
 *
 * Returns whether the key was taken, so a caller can skip its own handling.
 */
export function openMenuFromKeyboard(event: KeyboardEvent<HTMLElement>): boolean {
  if (!((event.shiftKey && event.key === "F10") || event.key === "ContextMenu")) return false;
  event.preventDefault();
  const rect = event.currentTarget.getBoundingClientRect();
  event.currentTarget.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: rect.left + 12,
      clientY: rect.bottom - 4,
    }),
  );
  return true;
}
