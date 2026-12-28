import type { ReactElement } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@bb-plugins/ui/tooltip";

/** Shows `label` on hover or keyboard focus of its one child, which must accept a ref. */
export function Hint({ label, children }: { label: string; children: ReactElement }) {
  if (label === "") return children;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
