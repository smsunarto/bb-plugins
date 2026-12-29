import { Badge } from "./badge";
import { cn } from "./utils";

/** A thread title's leading `[Scope]`, and the title without it. */
export interface TitleScope {
  scope: string;
  rest: string;
}

/**
 * Splits `[Source Control] Fix stale count` into its scope and the rest. Only
 * one bracket at the very start counts. Null means the title is plain text: no
 * leading bracket, an empty, nested or unclosed one, or nothing after it.
 */
export function splitTitleScope(title: string): TitleScope | null {
  const match = /^\s*\[([^[\]]+)\]([\s\S]+)$/.exec(title);
  const scope = match?.[1]!.trim();
  const rest = match?.[2]!.trim();
  return scope && rest ? { scope, rest } : null;
}

/**
 * The quiet chip a title's scope shows as, beside the rest of the title in an
 * `items-baseline` flex row. A long scope ends in "…" and never takes more than
 * 55% of the row; the title's own tooltip should name all of it. The brackets
 * stay in the text for screen readers.
 *
 * The scope's capitals sit in the middle of the pill whatever the font's own
 * line metrics are, and the pill's middle is that of the title's capitals: a
 * 13px or 14px title's are 2px taller than the chip's, so from the shared
 * baseline the chip goes up 1px. Its margins keep it from making the line taller.
 */
export function ScopeChip({ scope, className }: { scope: string; className?: string }) {
  return (
    <Badge
      data-slot="scope-chip"
      variant="outline"
      size="sm"
      className={cn(
        "relative -top-px -my-0.5 max-w-[min(55%,7.5rem)] border-[length:var(--hairline-width,1px)] border-current/30 leading-4 font-normal text-muted-foreground",
        className,
      )}
    >
      <span className="sr-only">[</span>
      {/* Clipped sideways only: trimmed to its capitals, the box ends above the descenders. */}
      <span
        data-slot="single-line"
        className="min-w-0 overflow-x-clip text-ellipsis whitespace-nowrap [text-box:trim-both_cap_alphabetic]"
      >
        {scope}
      </span>
      <span className="sr-only">{"] "}</span>
    </Badge>
  );
}
