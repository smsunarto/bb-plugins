// The report frame, its headings and the controls in them.
import { Icon } from "@bb-plugins/ui/icon";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { cn } from "@bb-plugins/ui/utils";
import { useContext, type ReactNode } from "react";
import { CardDepthContext } from "../../block/runtime";
import { FADE, RISE, useEntrance, type Entrance } from "./motion";
import { tint } from "./colors";

/* workaround:genui/show-all-at-end end */

/** The frame enters at once; only its rows are staggered (as layout.tsx's Card). */
const FRAME_RISE: Entrance = { ...RISE, stagger: false };

/** The outermost component draws the frame; inside a Card it sits flat. */
export function Frame({ label, children }: { label: string; children: ReactNode }) {
  const depth = useContext(CardDepthContext);
  const fade = useEntrance<HTMLDivElement>(FADE);
  const body = (
    <div ref={fade} className="@container flex min-w-0 flex-col gap-3">
      {children}
    </div>
  );
  if (depth > 0)
    return (
      <div aria-label={label} className="min-w-0 text-sm text-foreground">
        {body}
      </div>
    );
  return (
    <CardDepthContext value={1}>
      <section aria-label={label} className="min-w-0 text-sm text-foreground">
        {body}
      </section>
    </CardDepthContext>
  );
}

/** Outer frame for code-health report panels. */
export function ReportFrame({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section aria-label={label} className="min-w-0 text-sm text-foreground">
      {children}
    </section>
  );
}

/** The bordered frame every Project component shares: a quiet header strip over its rows. */
export function Panel({
  label,
  header,
  children,
}: {
  label: string;
  header: ReactNode;
  children: ReactNode;
}) {
  const rise = useEntrance<HTMLElement>(FRAME_RISE);
  return (
    <section
      ref={rise}
      aria-label={label}
      className="min-w-0 overflow-hidden rounded-lg border border-border bg-background text-sm text-foreground"
    >
      <header className="flex min-h-9 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-surface-recessed py-1 pl-3 pr-1 text-xs leading-5 text-muted-foreground">
        {header}
      </header>
      {children}
    </section>
  );
}

/**
 * A title with a quiet line under it; `aside` (a switch, a toggle) sits at the right, or under the title when the frame is narrow.
 * `meta` is a status line ("75 · 88% of src · 2 items") that stays on one line and ends in "…";
 * pass `metaProse` when it explains in sentences, so it wraps like a paragraph.
 */
export function Heading({
  title,
  meta,
  metaProse = false,
  aside,
}: {
  title: ReactNode;
  meta?: ReactNode;
  metaProse?: boolean;
  aside?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-2">
      <div className="flex min-w-[min(100%,15rem)] flex-1 flex-col">
        <h3
          className="m-0 min-w-0 truncate text-[17px] font-semibold leading-6 tracking-[-0.01em] text-foreground"
          title={typeof title === "string" ? title : undefined}
        >
          {title}
        </h3>
        {meta === undefined || meta === null ? null : (
          <div
            className={cn(
              "min-w-0 text-xs leading-5 text-muted-foreground",
              !metaProse && "truncate",
            )}
            title={metaProse ? undefined : plainMeta(meta)}
          >
            {meta}
          </div>
        )}
      </div>
      {aside}
    </div>
  );
}

/** One quiet line saying what is true: empty, nothing usable. */
export function Quiet({ children }: { children: ReactNode }) {
  return <p className="m-0 text-xs leading-5 text-muted-foreground">{children}</p>;
}

/** One quiet line with an optional leading icon. */
export function QuietLine({
  icon,
  children,
  className,
}: {
  icon?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <p
      className={cn(
        "m-0 flex min-w-0 items-start gap-2 text-xs leading-5 text-muted-foreground",
        className,
      )}
    >
      {icon === undefined ? null : (
        <Icon name={icon} aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      )}
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </p>
  );
}

/** A small two-or-more-way exclusive view switch (Map | List, By file | By severity). */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { readonly value: T; readonly label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <ToggleGroup
      type="single"
      size="sm"
      aria-label={label}
      value={value}
      // A press on the chosen option would clear it; a switch always has one.
      onValueChange={(next) => {
        if (next !== "") onChange(next as T);
      }}
      className="w-fit max-w-full shrink-0 justify-start gap-1 rounded-lg bg-surface-recessed p-1"
    >
      {options.map((option) => (
        <ToggleGroupItem
          key={option.value}
          value={option.value}
          title={option.label}
          className="h-5 min-w-0 shrink whitespace-nowrap px-2 text-xs leading-5 max-md:h-11 max-md:min-w-11 max-md:px-1 pointer-coarse:h-11 pointer-coarse:min-w-11 pointer-coarse:px-1"
        >
          <span className="truncate">{option.label}</span>
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

/**
 * Vertical grid lines every `step` of an axis `span` long, as a background:
 * one per tick on every row without a DOM node each.
 */
export function gridLines(step: number, span: number): string | undefined {
  if (!(step > 0) || !(span > 0)) return undefined;
  const percent = (step / span) * 100;
  return `repeating-linear-gradient(to right, ${tint("var(--border)", 70)} 0 1px, transparent 1px ${percent}%)`;
}

/** A heading's status line as plain text for its title, when it is all text. */
function plainMeta(meta: ReactNode): string | undefined {
  if (typeof meta === "string") return meta;
  if (Array.isArray(meta) && meta.every((part) => typeof part === "string")) return meta.join("");
  return undefined;
}
