/**
 * A height-bounded scroll region for text that can run long, such as a bulk
 * action's per-pull-request outcome. The native bar is hidden so it never
 * crowds the text; a thin bar in bb's scrollbar colour shows where the reader
 * is while it scrolls or under the pointer.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { cx } from "../format.ts";

type Thumb = { top: number; height: number };

const MIN_THUMB_PX = 16;
const IDLE_MS = 800;

export function ScrollBox({
  className,
  testId,
  children,
}: {
  /** Bounds the height, such as `max-h-40`. */
  className: string;
  testId?: string;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<Thumb | null>(null);
  const [scrolling, setScrolling] = useState(false);
  const idle = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Read only in resize and scroll callbacks, after layout, never while mounting.
  const measure = useCallback(() => {
    const element = box.current;
    if (!element) return;
    const { scrollHeight, clientHeight, scrollTop } = element;
    if (scrollHeight <= clientHeight + 1) {
      setThumb(null);
      return;
    }
    const height = Math.max(MIN_THUMB_PX, (clientHeight / scrollHeight) * clientHeight);
    const top = (scrollTop / (scrollHeight - clientHeight)) * (clientHeight - height);
    setThumb({ top, height });
  }, []);
  useEffect(() => {
    const element = box.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  }, [measure]);
  useEffect(
    () => () => {
      if (idle.current) clearTimeout(idle.current);
    },
    [],
  );
  const onScroll = () => {
    measure();
    setScrolling(true);
    if (idle.current) clearTimeout(idle.current);
    idle.current = setTimeout(() => setScrolling(false), IDLE_MS);
  };
  return (
    <div className="group/scroll relative min-h-0 min-w-0">
      <div
        ref={box}
        data-testid={testId}
        onScroll={onScroll}
        className={cx(
          "overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          className,
        )}
      >
        <div className="min-w-0 pe-2">{children}</div>
      </div>
      {thumb ? (
        <div
          aria-hidden
          className={cx(
            "pointer-events-none absolute end-0 w-1 rounded-full bg-foreground/20 transition-opacity duration-200",
            scrolling ? "opacity-100" : "opacity-0 group-hover/scroll:opacity-100",
          )}
          style={{ top: thumb.top, height: thumb.height }}
        />
      ) : null}
    </div>
  );
}
