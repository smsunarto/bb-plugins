import type { HTMLAttributes } from "react";
import { useActivityPulse } from "./hooks/use-activity-motion";
import { cn } from "./utils";

export function Skeleton({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  const motion = useActivityPulse();
  return (
    <div
      ref={motion.ref}
      className={cn(motion.className, "rounded-md bg-surface-selected", className)}
      {...props}
    />
  );
}
