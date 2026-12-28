import type { ReactElement, ReactNode } from "react";
import { Avatar, AvatarFallback, AvatarImage } from "@bb-plugins/ui/avatar";
import { Icon } from "@bb-plugins/ui/icon";
import { Kbd } from "@bb-plugins/ui/kbd";
import { Tooltip, TooltipContent, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import { cn } from "@bb-plugins/ui/utils";
import type { Priority } from "../lib/types";

/** The name of an icon button, with its shortcut. */
export function Hint({
  label,
  keys,
  children,
}: {
  label: ReactNode;
  keys?: string;
  children: ReactElement;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="bottom">
        {label}
        {keys ? <Kbd>{keys}</Kbd> : null}
      </TooltipContent>
    </Tooltip>
  );
}

const PRIORITY_TONE = ["text-destructive-text", "text-warning-text", "text-muted-foreground"];

/** P0 fills its square, P1 fills every bar and P2 only the first. Dashes mean no priority. */
export function PriorityGlyph({
  priority,
  className,
}: {
  priority: Priority | null;
  className?: string;
}) {
  const bars = [
    [2, 9, 4],
    [6.5, 6, 7],
    [11, 3, 10],
  ] as const;
  return (
    <svg
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden
      className={cn(
        "size-3.5 shrink-0",
        priority === null ? "text-muted-foreground" : PRIORITY_TONE[priority],
        className,
      )}
    >
      {priority === 0 ? (
        <path
          fillRule="evenodd"
          d="M4 1.5A2.5 2.5 0 0 0 1.5 4v8A2.5 2.5 0 0 0 4 14.5h8a2.5 2.5 0 0 0 2.5-2.5V4A2.5 2.5 0 0 0 12 1.5H4Zm3.1 3.25h1.8l-.25 4h-1.3l-.25-4ZM8 9.75a.95.95 0 1 1 0 1.9.95.95 0 0 1 0-1.9Z"
        />
      ) : (
        bars.map(([x, y, height], index) =>
          priority === null ? (
            <rect key={x} x={x} y={7.25} width={3} height={1.5} rx={0.5} opacity={0.7} />
          ) : (
            <rect
              key={x}
              x={x}
              y={y}
              width={3}
              height={height}
              rx={1}
              opacity={priority === 1 || index === 0 ? 1 : 0.35}
            />
          ),
        )
      )}
    </svg>
  );
}

/** How much of the review has feedback, as Linear counts sub-issues. */
export function Progress({ done, total }: { done: number; total: number }) {
  const ring = 2 * Math.PI * 5.5;
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
      <svg viewBox="0 0 14 14" fill="none" strokeWidth={1.5} aria-hidden className="size-3.5">
        <circle cx={7} cy={7} r={5.5} stroke="currentColor" opacity={0.4} />
        <circle
          cx={7}
          cy={7}
          r={5.5}
          transform="rotate(-90 7 7)"
          strokeDasharray={ring}
          strokeDashoffset={ring * (1 - done / total)}
          className="stroke-success transition-[stroke-dashoffset] duration-200 ease-out motion-reduce:transition-none"
        />
      </svg>
      <span>
        {done}/{total}
        <span className="sr-only"> findings with feedback</span>
      </span>
    </span>
  );
}

/** The PR author. Falls back to an initial offline or for an unknown login. */
export function Author({
  login,
  reviewed = false,
  className,
}: {
  login: string;
  reviewed?: boolean;
  className?: string;
}) {
  return (
    <span aria-hidden className="relative flex shrink-0">
      <Avatar className={className}>
        {login ? (
          <AvatarImage src={`https://github.com/${encodeURIComponent(login)}.png?size=64`} alt="" />
        ) : null}
        <AvatarFallback className="text-xs uppercase">{login.charAt(0) || "?"}</AvatarFallback>
      </Avatar>
      {reviewed ? (
        <span className="absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full bg-background text-success-foreground">
          <Icon name="CircleCheck" className="size-3.5" aria-hidden />
        </span>
      ) : null}
    </span>
  );
}
