/**
 * The review's small parts, shared by the rail, the diff's annotations and
 * the thread tab's card: the checkbox, the priority chip and the author
 * marks, drawn as boards A, A3 and B draw them.
 */
import { createContext, useContext, type ReactNode } from "react";
import type { Viewer } from "../core/items.ts";
import { Checkbox as UiCheckbox } from "@bb-plugins/ui/checkbox";
import { cx } from "./format.ts";
import { cn } from "@bb-plugins/ui/utils";
import { Avatar, AvatarFallback, AvatarImage } from "@bb-plugins/ui/avatar";
import { Badge } from "@bb-plugins/ui/badge";
import { Label } from "@bb-plugins/ui/label";

/** shadcn's Checkbox with its label: `label` names it when no visible `children` follow the mark. */
export function Checkbox({
  checked,
  label,
  onChange,
  className,
  testId,
  children,
}: {
  checked: boolean;
  label: string;
  onChange: (checked: boolean) => void;
  className?: string;
  testId?: string;
  /** A visible label after the mark; without one, `label` names it for assistive tech. */
  children?: ReactNode;
}) {
  return (
    <Label
      className={cx(
        "relative flex shrink-0 cursor-pointer items-center",
        children ? "pointer-coarse:min-h-11" : undefined,
        className,
      )}
    >
      <UiCheckbox
        checked={checked}
        aria-label={children ? undefined : label}
        data-testid={testId}
        onCheckedChange={(next) => onChange(next === true)}
        className="relative size-4 pointer-coarse:after:absolute pointer-coarse:after:-inset-3.5 data-[state=checked]:border-transparent data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground"
      />
      {children}
    </Label>
  );
}

const PRIORITY = ["destructive", "warning", "secondary", "secondary"] as const;

/** P0 to P3. Only findings have one. */
export function PriorityChip({ priority }: { priority: number }) {
  return (
    <Badge
      variant={PRIORITY[priority] ?? PRIORITY[3]}
      className="h-4 rounded-sm px-1 py-0 leading-3 font-bold"
    >
      P{priority}
    </Badge>
  );
}

/** A small pill after a line's author: Pending, Outdated, Resolved. */
export function StatePill({ tone, children }: { tone: "warning" | "quiet"; children: ReactNode }) {
  return (
    <Badge variant={tone === "warning" ? "warning" : "outline"} size="sm">
      {children}
    </Badge>
  );
}

/** bb's and SlopCop's mark: a robot on a control tile. */
export function BotMark() {
  return (
    <span
      aria-hidden
      className="flex size-4 shrink-0 items-center justify-center rounded-[4px] bg-surface-raised"
    >
      <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden>
        <path
          d="M12 8V4H8M6 8h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM15 13v2M9 13v2"
          fill="none"
          stroke="var(--tertiary-foreground)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

/**
 * A GitHub login's avatar. GitHub serves any login's at a fixed URL, used
 * when the forge gave none; one size for every mark, so the browser fetches
 * each login once. Until it loads, or offline, the login's initial shows, or
 * a plain disc in `fallbackClassName`.
 */
export function GitHubAvatar({
  login,
  url,
  className,
  fallbackClassName,
}: {
  login: string;
  url?: string | null;
  className?: string;
  fallbackClassName?: string;
}) {
  return (
    <Avatar aria-hidden className={className}>
      <AvatarImage
        src={url ?? `https://github.com/${encodeURIComponent(login)}.png?size=48`}
        alt=""
      />
      <AvatarFallback
        className={cn("text-[9px] leading-none text-muted-foreground uppercase", fallbackClassName)}
      >
        {fallbackClassName ? null : login.charAt(0)}
      </AvatarFallback>
    </Avatar>
  );
}

/** Who "You" is: the GitHub account the review is read as; null before any read. */
export const ViewerContext = createContext<Viewer | null>(null);

/** The reader's own mark on a draft, as board A3 draws "You". */
export function YouMark() {
  return <span aria-hidden className="size-3.5 shrink-0 rounded-full bg-primary" />;
}

/** The reader on a draft or composer: their avatar and login, or the dot and "You" before bb knows them. */
export function Me() {
  const viewer = useContext(ViewerContext);
  return (
    <>
      {viewer ? (
        <GitHubAvatar login={viewer.login} url={viewer.avatarUrl} className="size-3.5" />
      ) : (
        <YouMark />
      )}
      <span className="text-[12px] leading-4 font-semibold text-foreground" data-testid="sc-me">
        {viewer?.login ?? "You"}
      </span>
    </>
  );
}

/** An item an agent is fixing: the dashed warning ring, in the checkbox's 16 px box (board A4). */
export function FixingMark() {
  return (
    <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">
      <RunGlyph state="running" />
    </span>
  );
}

/** The ✓, dashed ring and ✕ a review run's state is drawn with. */
export function RunGlyph({ state }: { state: "running" | "done" | "failed" }) {
  if (state === "running")
    return (
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden className="shrink-0">
        <circle
          cx="6"
          cy="6"
          r="4.4"
          fill="none"
          stroke="var(--warning)"
          strokeWidth="1.4"
          strokeDasharray="2.2 2"
        />
      </svg>
    );
  if (state === "failed")
    return (
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden className="shrink-0">
        <path
          d="M3.5 3.5L8.5 8.5M8.5 3.5L3.5 8.5"
          fill="none"
          stroke="var(--destructive)"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    );
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden className="shrink-0">
      <path
        d="M2.5 6.3L4.8 8.5L9.5 3.5"
        fill="none"
        stroke="var(--success)"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
