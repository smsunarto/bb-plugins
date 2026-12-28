import type { ComponentProps, MouseEvent } from "react";
import {
  experimental_SidebarNavigationIcon as NavigationIcon,
  experimental_useSidebarNavigationSplit as useSplit,
  type ExperimentalSidebarNavigationActions as Actions,
  type ExperimentalSidebarNavigationItem as Item,
} from "@get-bb/plugin-sdk/app";
import { DropdownMenuItem } from "@bb-plugins/ui/dropdown-menu";
import { navigationLabel } from "./navigation-label";

/** Modifier clicks open the destination in a browser tab, as in bb's own navigation. */
export function activationTarget(event: MouseEvent): "current" | "tab" {
  return event.metaKey || event.ctrlKey || event.button === 1 ? "tab" : "current";
}

/** A destination button's behavior and names, shared by the rail and the list. */
export function useDestination(item: Item, actions: Actions, active: boolean) {
  const { splitProps } = useSplit(item.id);
  const activate = (event: MouseEvent) =>
    actions.activate(item.id, { target: activationTarget(event) });
  return {
    type: "button",
    ...splitProps,
    // bb's own list rows carry the item id here; keyboard tools such as
    // Vimium find rows by it rather than by their translatable labels.
    "data-sidebar-navigation-item": item.id,
    "aria-current": active ? "page" : undefined,
    "aria-label": navigationLabel(item),
    "aria-keyshortcuts": item.shortcut?.ariaKeyShortcuts,
    "aria-busy": item.isLoading || undefined,
    disabled: item.isDisabled,
    onClick: activate,
    onAuxClick: (event: MouseEvent) => {
      if (event.button === 1) activate(event);
    },
  } as const;
}

/** The colored dot for a badge, on a menu row or a More button. */
export function BadgeDot({ tone }: { tone?: string }) {
  return (
    <span
      className="gtd-menu-dot size-1.5 shrink-0 rounded-full bg-primary"
      data-tone={tone}
      aria-hidden
    />
  );
}

/** A destination in either More menu: its icon, name and badge dot, then `children`. */
export function NavMenuItem({
  item,
  children,
  ...props
}: { item: Item } & ComponentProps<typeof DropdownMenuItem>) {
  const label = navigationLabel(item);
  return (
    <DropdownMenuItem
      aria-label={label}
      aria-keyshortcuts={item.shortcut?.ariaKeyShortcuts}
      aria-busy={item.isLoading || undefined}
      textValue={item.label}
      disabled={item.isDisabled}
      {...props}
    >
      <NavigationIcon icon={item.icon} className="size-3.5 shrink-0" />
      <span className="max-w-52 truncate" title={label}>
        {item.label}
      </span>
      {item.badge && <BadgeDot tone={item.badge.tone} />}
      {children}
    </DropdownMenuItem>
  );
}
