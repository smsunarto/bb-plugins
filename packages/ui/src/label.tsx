import * as React from "react";
import * as LabelPrimitive from "@radix-ui/react-label";

import { cn } from "./utils";
import { plainText, singleLine } from "./single-line";

/**
 * One line, ending in "…" when it doesn't fit, with the full text in `title`.
 *
 * A text-only label is an inline-block that clips on x only, so descenders under
 * `leading-none` stay whole. A label that holds a control (a switch, a checkbox)
 * becomes an inline-flex row that stops clipping, so the control's focus ring
 * stays whole, and its text ends in "…" through the span `singleLine` puts
 * around it. With `asChild` the one child element passes through untouched.
 */
/** A label holding a control: an inline-flex row that leaves the control's focus ring whole. */
const CONTROL_ROW =
  "has-[button,input,select,textarea]:inline-flex has-[button,input,select,textarea]:items-center has-[button,input,select,textarea]:gap-2 has-[button,input,select,textarea]:overflow-x-visible";

const Label = React.forwardRef<
  React.ComponentRef<typeof LabelPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof LabelPrimitive.Root>
>(({ className, children, title, asChild, ...props }, ref) => (
  <LabelPrimitive.Root
    ref={ref}
    asChild={asChild}
    title={title ?? (asChild ? slottedText(children) : plainText(children))}
    className={cn(
      "inline-block min-w-0 max-w-full overflow-x-clip text-ellipsis whitespace-nowrap align-top text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70",
      CONTROL_ROW,
      className,
    )}
    {...props}
  >
    {asChild ? children : singleLine(children)}
  </LabelPrimitive.Root>
));
Label.displayName = LabelPrimitive.Root.displayName;

/**
 * The fallback title for an `asChild` label: the slotted element's own plain
 * text, unless that element already sets a title (the Slot keeps a child's props).
 */
function slottedText(children: React.ReactNode): string | undefined {
  if (!React.isValidElement<{ children?: React.ReactNode; title?: string }>(children))
    return undefined;
  if (children.props.title !== undefined) return undefined;
  return plainText(children.props.children);
}

export { Label };
