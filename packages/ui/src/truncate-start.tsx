import type { HTMLAttributes } from "react";
import { cn } from "./utils";

interface TruncateStartProps extends HTMLAttributes<HTMLSpanElement> {
  children: string;
}

export function TruncateStart({ children, className, ...props }: TruncateStartProps) {
  return (
    <span
      title={children}
      {...props}
      dir="rtl"
      className={cn("block w-min max-w-full truncate", className)}
    >
      {`‎${children}‎`}
    </span>
  );
}
