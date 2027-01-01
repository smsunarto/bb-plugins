import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import { useId, useState, type ReactNode } from "react";
import { FOCUS_RING } from "./styles";
import { SMOOTH_HEIGHT_CLASS, useSmoothHeight } from "./motion";

export function Chevron({ open }: { open: boolean }) {
  return (
    <Icon
      name="ChevronRight"
      aria-hidden
      className={cn(
        "size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-hover:text-foreground motion-reduce:transition-none",
        open && "rotate-90",
      )}
    />
  );
}

/** A row that opens to a body: the body mounts on first open, and the height glides on the user's click. */
export function Disclosure({
  open,
  onToggle,
  header,
  label,
  children,
  className,
}: {
  open: boolean;
  onToggle: () => void;
  header: ReactNode;
  label?: string;
  children: () => ReactNode;
  className?: string;
}) {
  const id = useId();
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const { outer, inner } = useSmoothHeight<HTMLDivElement, HTMLDivElement>();
  return (
    <div ref={outer} className={cn("min-w-0", SMOOTH_HEIGHT_CLASS, className)}>
      <div ref={inner} className="flex min-w-0 flex-col">
        <button
          type="button"
          id={`${id}-header`}
          aria-expanded={open}
          aria-controls={`${id}-body`}
          aria-label={label}
          onClick={onToggle}
          className={cn(
            "group flex w-full min-w-0 cursor-pointer touch-manipulation items-start gap-2 rounded-md text-left max-md:min-h-11 max-md:items-center pointer-coarse:min-h-11 pointer-coarse:items-center",
            FOCUS_RING,
          )}
        >
          {header}
        </button>
        <section
          id={`${id}-body`}
          aria-labelledby={`${id}-header`}
          hidden={!open}
          className={cn("min-w-0 flex-col", open ? "flex" : "hidden")}
        >
          {mounted ? children() : null}
        </section>
      </div>
    </div>
  );
}

/** A string list kept by usePersistedState: anything else stored is refused. */
export function acceptStrings(stored: unknown): string[] | null {
  return Array.isArray(stored) && stored.every((item) => typeof item === "string") ? stored : null;
}
