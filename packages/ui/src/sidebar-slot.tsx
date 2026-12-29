import { useRef, type ReactNode } from "react";
import { useSidebarColumnFill } from "./sidebar-fill";

/**
 * Gives a `SidebarList` bb's whole sidebar column, where the main sidebar's
 * list starts and ends. Use it as the root of a nav panel's
 * `experimental_sidebar`, so the list scrolls itself and bb's column does not.
 *
 * workaround:source-control/sidebar-fill (manual removal; see workarounds.json)
 * bb pads a plugin's sidebar by 8px at its sides and 10px below. The margins
 * give that back.
 */
export function SidebarSlot({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useSidebarColumnFill(ref);
  return (
    <div ref={ref} className="-mx-2 -mb-2.5 flex min-h-0 flex-col">
      {children}
    </div>
  );
}
