import * as React from "react";
import * as LabelPrimitive from "@radix-ui/react-label";

import { cn } from "./utils";
import { plainText, singleLine } from "./single-line";

/**
 * One line, ending in "…" when it doesn't fit, with the full text in `title`.
 *
 * A text-only label is an inline-block that clips on x only, so descenders under
 * `leading-none` stay whole. A label that holds a control (a switch, a checkbox)
 * stops clipping, so the control's focus ring stays whole; a flex label then
 * truncates through the span `singleLine` puts around its text.
 */
const Label = React.forwardRef<
  React.ComponentRef<typeof LabelPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof LabelPrimitive.Root>
>(({ className, children, title, ...props }, ref) => (
  <LabelPrimitive.Root
    ref={ref}
    title={title ?? plainText(children)}
    className={cn(
      "inline-block min-w-0 max-w-full overflow-x-clip text-ellipsis whitespace-nowrap align-top text-sm font-medium leading-none has-[button,input,select,textarea]:overflow-x-visible peer-disabled:cursor-not-allowed peer-disabled:opacity-70",
      className,
    )}
    {...props}
  >
    {singleLine(children)}
  </LabelPrimitive.Root>
));
Label.displayName = LabelPrimitive.Root.displayName;

export { Label };
