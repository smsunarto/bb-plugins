import { useCallback, useRef, type ReactElement } from "react";
import { Slot } from "@radix-ui/react-slot";
import { CompactLongPressMenu } from "@bb-plugins/ui/compact-long-press-menu";
import { DropdownMenuItem, DropdownMenuLabel } from "@bb-plugins/ui/dropdown-menu";
import {
  CompactViewportOverrideProvider,
  useIsCompactViewport,
} from "@bb-plugins/ui/hooks/use-compact-viewport";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { Icon, type IconProps } from "@bb-plugins/ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import { haptic } from "@bb-plugins/ui/lib/native-shell";
import { cn } from "@bb-plugins/ui/utils";

/** A secondary action the long-press drawer lists under the header. */
export interface LongPressAction {
  key: string;
  label: string;
  icon?: IconProps["name"];
  destructive?: boolean;
  disabled?: boolean;
  /** Why the action is disabled, shown after its label. */
  reason?: string;
  onSelect(): void;
}

/** The drawer's heading: what the control is, and optionally what it does. */
export interface LongPressHeader {
  title: string;
  description?: string;
}

export interface LongPressHintProps {
  /** The drawer's accessible name, and its header unless `header` says otherwise. */
  label: string;
  /**
   * The visible header. `false` shows none, for an icon button whose only action
   * row already names it, as iOS does.
   */
  header?: LongPressHeader | false;
  actions?: readonly LongPressAction[];
  disabled?: boolean;
  /** One element that takes pointer handlers, as for a Radix `asChild` trigger. */
  children: ReactElement;
}

/**
 * Bring focus back after an action that removed the control along with its drawer,
 * which would otherwise leave focus on `<body>`: to what had it before the hold,
 * such as the editor, when that is still there to take it.
 */
function restoreFocusAfter(previous: HTMLElement | null) {
  if (previous === null) return;
  window.requestAnimationFrame(() => {
    const active = previous.ownerDocument.activeElement;
    if (active !== null && active !== previous.ownerDocument.body) return;
    if (!previous.isConnected || previous.closest("[inert], [aria-hidden='true']") !== null) return;
    previous.focus({ preventScroll: true });
  });
}

/**
 * On a touch screen, a hold on `children` opens bb's compact long-press drawer
 * with the control's tooltip text and its secondary actions, since a hover
 * tooltip never shows there. A quick tap still reaches the control.
 *
 * Only coarse pointers get it: bb's menu also opens on a mouse right-click and
 * has no anchor above the compact breakpoint. The override keeps the drawer
 * form on a tablet, whose width would otherwise ask for a floating menu.
 *
 * A fine pointer gets the same wrappers, disabled and passing the viewport
 * through, so a change of pointer never remounts the control.
 */
export function LongPressHint({ label, header, actions, disabled, children }: LongPressHintProps) {
  const coarse = usePointerCoarse();
  const compact = useIsCompactViewport();
  const focusBeforeHold = useRef<HTMLElement | null>(null);
  const onOpenChange = useCallback((open: boolean) => {
    if (!open) return;
    const active = document.activeElement;
    focusBeforeHold.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
    haptic("light");
  }, []);
  return (
    <CompactViewportOverrideProvider isCompactViewport={coarse || compact}>
      <CompactLongPressMenu
        label={label}
        disabled={disabled || !coarse}
        onOpenChange={onOpenChange}
        items={
          <LongPressItems
            header={header === undefined ? { title: label } : header}
            actions={actions}
            focusBeforeHold={focusBeforeHold}
          />
        }
      >
        {/* iOS starts a text selection under a held finger unless the target opts out. */}
        <Slot className={coarse ? "select-none" : undefined}>{children}</Slot>
      </CompactLongPressMenu>
    </CompactViewportOverrideProvider>
  );
}

/**
 * bb's drawer rows keep its text size and reach touch size only below its
 * compact breakpoint. The forced drawer on a tablet sits above it, so the rows
 * take bb's phone padding here, and 44px, the touch-target minimum, everywhere.
 */
const TOUCH_ROW_CLASS = "min-h-11 py-2";

function LongPressItems(props: {
  header: LongPressHeader | false;
  actions?: readonly LongPressAction[];
  focusBeforeHold: { current: HTMLElement | null };
}) {
  const { header } = props;
  return (
    <>
      {header === false ? null : (
        // bb's thread drawer heads its rows with this label. The title (a file name, a
        // model) stays on one line and ends in "…"; a description below it wraps.
        <DropdownMenuLabel className="min-w-0 text-sm">
          <span
            className={cn(
              "block truncate",
              header.description !== undefined && "font-medium text-foreground",
            )}
            title={header.title}
          >
            {header.title}
          </span>
          {header.description === undefined ? null : (
            <span className="block whitespace-pre-line break-words font-normal">
              {header.description}
            </span>
          )}
        </DropdownMenuLabel>
      )}
      {props.actions?.map((action) => {
        // bb fades a disabled row whole. A reason fades the label and icon alone, so the
        // text that says why stays readable.
        const reason = action.disabled ? action.reason : undefined;
        return (
          <DropdownMenuItem
            key={action.key}
            disabled={action.disabled}
            variant={action.destructive ? "destructive" : "default"}
            className={cn(TOUCH_ROW_CLASS, reason && "data-[disabled]:opacity-100")}
            onSelect={() => {
              action.onSelect();
              restoreFocusAfter(props.focusBeforeHold.current);
            }}
          >
            {action.icon ? (
              <Icon name={action.icon} aria-hidden className={cn(reason && "opacity-50")} />
            ) : null}
            <span className={cn("min-w-0 flex-1", reason && "opacity-50")}>{action.label}</span>
            {reason ? (
              <span className="shrink-0 text-sm text-muted-foreground">{reason}</span>
            ) : null}
          </DropdownMenuItem>
        );
      })}
    </>
  );
}

type TooltipContentProps = Parameters<typeof TooltipContent>[0];

/**
 * A control's hover tooltip and its touch long-press drawer from one label: the
 * tooltip shows `label` (or `tooltip`), and the drawer heads with it.
 */
export function TooltipHint({
  tooltip,
  side = "top",
  sideOffset,
  tooltipClassName,
  children,
  ...hint
}: LongPressHintProps & {
  /** The tooltip's text when it differs from the drawer's header. */
  tooltip?: string;
  side?: TooltipContentProps["side"];
  sideOffset?: number;
  tooltipClassName?: string;
}) {
  return (
    <Tooltip>
      <LongPressHint {...hint}>
        <TooltipTrigger asChild>{children}</TooltipTrigger>
      </LongPressHint>
      <TooltipContent side={side} sideOffset={sideOffset} className={tooltipClassName}>
        {tooltip ?? hint.label}
      </TooltipContent>
    </Tooltip>
  );
}
