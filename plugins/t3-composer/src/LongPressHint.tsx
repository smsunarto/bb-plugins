import { useCallback, type ReactElement, type ReactNode } from "react";
import { Slot } from "@radix-ui/react-slot";
import { CompactLongPressMenu } from "@bb-plugins/ui/compact-long-press-menu";
import { DropdownMenuItem, DropdownMenuLabel } from "@bb-plugins/ui/dropdown-menu";
import { CompactViewportOverrideProvider } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { Icon, type IconProps } from "@bb-plugins/ui/icon";
import { haptic } from "@bb-plugins/ui/lib/native-shell";

/** A secondary action the long-press drawer lists under the label. */
export interface LongPressAction {
  key: string;
  label: string;
  icon?: IconProps["name"];
  destructive?: boolean;
  disabled?: boolean;
  onSelect(): void;
}

interface LongPressHintProps {
  /** The tooltip's text: the drawer's visible header and accessible name. */
  label: string;
  /** The drawer's header when it differs from `label`, such as a multi-line list. */
  header?: ReactNode;
  actions?: readonly LongPressAction[];
  disabled?: boolean;
  /** One element that takes pointer handlers, as for a Radix `asChild` trigger. */
  children: ReactElement;
}

/**
 * On a touch screen, a hold on `children` opens bb's compact long-press drawer
 * with the control's tooltip text and its secondary actions, since a hover
 * tooltip never shows there. A quick tap still reaches the control.
 *
 * Only coarse pointers get it: bb's menu also opens on a mouse right-click and
 * has no anchor above the compact breakpoint. The override keeps the drawer
 * form on a tablet, whose width would otherwise ask for a floating menu.
 */
export function LongPressHint({ label, header, actions, disabled, children }: LongPressHintProps) {
  const coarse = usePointerCoarse();
  const onOpenChange = useCallback((open: boolean) => {
    if (open) haptic("light");
  }, []);
  if (!coarse) return children;
  return (
    <CompactViewportOverrideProvider isCompactViewport>
      <CompactLongPressMenu
        label={label}
        disabled={disabled}
        onOpenChange={onOpenChange}
        items={<LongPressItems label={label} header={header} actions={actions} />}
      >
        {/* iOS starts a text selection under a held finger unless the target opts out. */}
        <Slot className="select-none">{children}</Slot>
      </CompactLongPressMenu>
    </CompactViewportOverrideProvider>
  );
}

function LongPressItems(props: {
  label: string;
  header?: ReactNode;
  actions?: readonly LongPressAction[];
}) {
  // An icon button whose tooltip names its own action shows that action alone, as iOS does.
  const repeated =
    props.header === undefined && props.actions?.some((action) => action.label === props.label);
  return (
    <>
      {repeated ? null : (
        // bb's thread drawer heads its rows with this label; the compact one drops unknown
        // props, so the marker rides on its text.
        <DropdownMenuLabel className="whitespace-pre-line break-words">
          <span data-t3-long-press-label="">{props.header ?? props.label}</span>
        </DropdownMenuLabel>
      )}
      {props.actions?.map((action) => (
        <DropdownMenuItem
          key={action.key}
          disabled={action.disabled}
          variant={action.destructive ? "destructive" : "default"}
          onSelect={action.onSelect}
        >
          {action.icon ? <Icon name={action.icon} aria-hidden /> : null}
          {action.label}
        </DropdownMenuItem>
      ))}
    </>
  );
}
