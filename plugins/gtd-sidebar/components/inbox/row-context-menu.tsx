import type { RefObject } from "react";
import { ContextMenu, ContextMenuLabel, ContextMenuTrigger } from "@bb-plugins/ui/context-menu";
import type { SelectionMenu } from "../../hooks/use-selection-menu";
import { MenuSeparator, MenuSurface } from "./menu-surface";
import { ContextMenuRows, ThreadContextMenuItems } from "./thread-menu-actions";
import { useThreadRename } from "./inline-rename";
import type { RowMenuTarget } from "./row-menu";

/**
 * The desktop menu for whichever row was right-clicked: the GTD lifecycle
 * moves, then bb's thread actions.
 *
 * One menu serves the list. Radix opens a context menu only from its own
 * trigger, so the list forwards a row's `contextmenu` to the hidden trigger
 * here (`openRowContextMenu`); the menu still opens at the pointer, which is
 * all Radix reads from the event.
 */
export function RowContextMenu({
  target,
  selectionMenu,
  onClearSelection,
  triggerRef,
  onOpenChange,
}: {
  /** The row the menu is for; null before the first right-click. */
  target: RowMenuTarget | null;
  /** The menu for all selected rows, in place of one row's. */
  selectionMenu: SelectionMenu | null;
  /** Escape closes the selection's menu and clears the selection, as bb's does. */
  onClearSelection: () => void;
  triggerRef: RefObject<HTMLSpanElement | null>;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <ContextMenu onOpenChange={onOpenChange}>
      <ContextMenuTrigger asChild>
        <span ref={triggerRef} hidden />
      </ContextMenuTrigger>
      {selectionMenu !== null ? (
        <MenuSurface
          aria-label={`Actions for ${selectionMenu.heading}`}
          onEscapeKeyDown={onClearSelection}
        >
          <ContextMenuLabel className="font-normal text-muted-foreground">
            <span className="block truncate">{selectionMenu.heading}</span>
            {selectionMenu.detail === undefined ? null : (
              <span className="block truncate text-2xs">{selectionMenu.detail}</span>
            )}
          </ContextMenuLabel>
          <MenuSeparator />
          <ContextMenuRows groups={selectionMenu.groups} />
        </MenuSurface>
      ) : target !== null ? (
        <RowContextMenuSurface target={target} />
      ) : null}
    </ContextMenu>
  );
}

function RowContextMenuSurface({ target }: { target: RowMenuTarget }) {
  // The row draws the editor; this instance only starts it, once the menu
  // has handed focus back.
  const rename = useThreadRename(target.thread.id, target.thread.displayTitle);
  return (
    <MenuSurface aria-label="Thread actions" onCloseAutoFocus={rename.onCloseAutoFocus}>
      <ThreadContextMenuItems
        thread={target.thread}
        plan={target.plan}
        extraRows={target.extraRows}
        requestRename={() => rename.startEditingFromMenu()}
      />
    </MenuSurface>
  );
}

/** Opens the shared menu at a point, the way a right-click on its trigger would. */
export function openRowContextMenu(trigger: HTMLElement | null, x: number, y: number): void {
  trigger?.dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }),
  );
}
