import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { useActivityMotion } from "./hooks/use-activity-motion";
import { cn } from "./utils";

// A small filled circle that marks a row's or a badge's status. It is decorative unless the
// caller names it: pass `aria-label` (and `role="img"`) when the dot is the only status cue.
const statusDotVariants = cva("inline-block shrink-0 rounded-full", {
  variants: {
    tone: {
      neutral: "bg-muted-foreground",
      primary: "bg-primary",
      success: "bg-success",
      warning: "bg-warning",
      destructive: "bg-destructive",
      info: "bg-(--timeline-accent,var(--primary))",
      attention: "bg-(--attention,var(--warning))",
      muted: "bg-muted-foreground/40",
      /** The surrounding text colour, for a dot that follows its row's ink or a data colour set with `text-*`. */
      current: "bg-current",
    },
    size: {
      default: "size-2",
      sm: "size-1.5",
    },
  },
  defaultVariants: { tone: "neutral", size: "default" },
});

function StatusDot({
  className,
  tone,
  size,
  pulse = false,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof statusDotVariants> & { pulse?: boolean }) {
  const motion = useActivityMotion("pulse", pulse);
  return (
    <span
      ref={motion.ref}
      data-slot="status-dot"
      aria-hidden={props["aria-label"] ? undefined : true}
      className={cn(statusDotVariants({ tone, size }), motion.className, className)}
      {...props}
    />
  );
}

export { StatusDot, statusDotVariants };
