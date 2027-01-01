import { createTwoFilesPatch } from "diff";
import { experimental_Diff as Diff, experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@bb-plugins/ui/utils";
import { TOUCH } from "./page.tsx";

const SPLIT_WIDTH = 720;

/** Side by side when the card, not the window, has room for it. */
function useSplit() {
  const ref = useRef<HTMLDivElement>(null);
  const [split, setSplit] = useState(false);
  useEffect(() => {
    const card = ref.current;
    // Test DOMs have no ResizeObserver; every browser bb supports does.
    if (card === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) =>
      setSplit((entry?.contentRect.width ?? 0) >= SPLIT_WIDTH),
    );
    observer.observe(card);
    return () => observer.disconnect();
  }, []);
  return { ref, split };
}

/** Two versions of one text, drawn with bb's own diff viewer. */
export default function DiffCard({
  path,
  note,
  before,
  after,
}: {
  path: string;
  /** Which side is which, such as "Saved, then yours". */
  note: string;
  before: string;
  after: string;
}) {
  const { ref, split } = useSplit();
  const [open, setOpen] = useState(true);
  const [copied, setCopied] = useState(false);
  const { patch, added, removed } = useMemo(() => {
    const text = createTwoFilesPatch(path, path, before, after);
    const count = (mark: string) =>
      text.split("\n").filter((line) => line.startsWith(mark) && !line.startsWith(mark.repeat(3)))
        .length;
    return { patch: text, added: count("+"), removed: count("-") };
  }, [path, before, after]);
  const copy = () =>
    void navigator.clipboard.writeText(patch).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
      return undefined;
    });
  return (
    <div ref={ref} className="min-w-0 overflow-hidden rounded-lg border border-border bg-card">
      <div className="flex min-h-10 min-w-0 items-center gap-2 pr-2 pl-1">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          tone="muted"
          className={cn(TOUCH, "aria-expanded:not-hover:bg-transparent")}
          aria-expanded={open}
          aria-label={open ? "Hide the changes" : "Show the changes"}
          onClick={() => setOpen(!open)}
        >
          <Icon name={open ? "ChevronDown" : "ChevronRight"} className="size-3.5" aria-hidden />
        </Button>
        <Icon name="DiffModified" className="size-4 shrink-0 text-warning" aria-hidden />
        <span className="min-w-0 truncate font-medium" title={path}>
          {path}
        </span>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{note}</span>
        <span className="shrink-0 font-mono text-xs text-success">+{added}</span>
        <span className="shrink-0 font-mono text-xs text-destructive-text">−{removed}</span>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          tone="muted"
          className={TOUCH}
          aria-label={copied ? "Copied" : "Copy the changes"}
          onClick={copy}
        >
          <Icon name={copied ? "Check" : "Copy"} className="size-3.5" aria-hidden />
        </Button>
      </div>
      {open && (
        <div className="border-t border-border">
          <Diff
            patch={patch}
            path={path}
            view={split ? "split" : "unified"}
            overflow="wrap"
            experimental_fullFileContents={{
              old: { path, content: before },
              new: { path, content: after },
            }}
            className={cn("min-w-0")}
          />
        </div>
      )}
    </div>
  );
}
