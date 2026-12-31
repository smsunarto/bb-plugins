import { stepStatus } from "../../../core/kit/fields";
import {
  // workaround:genui/lazy-markdown-height begin
  memo,
  // workaround:genui/lazy-markdown-height end
  useContext,
  type ReactNode,
} from "react";
import { Markdown } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import {
  HalfWrittenContext,
  InTableContext,
  StreamingContext,
  useUiRuntime,
} from "../../block/runtime";
import {
  finiteNumber,
  formatNumber,
  isObject,
  list,
  optionalText,
  text,
  tone,
  INFO_WASH,
  TONE_BADGE,
  TONE_DOT,
  TONE_STATUS_DOT,
  TONE_TEXT,
  type Props,
} from "../../block/values";
import { EASE_OUT_EXPO, FADE, GROW_X, RISE, useEntrance } from "../kit/motion";
import { Badge as BadgeView } from "@bb-plugins/ui/badge";
import { Progress as ProgressBar } from "@bb-plugins/ui/progress";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Loading } from "../kit/loading";
import { StatusDot } from "@bb-plugins/ui/status-dot";
import { WithTooltip } from "../kit/iconButton";

export function Text({ props }: { props: Props }) {
  const ref = useEntrance<HTMLDivElement>(FADE);
  return (
    <div ref={ref} className="min-w-0">
      <Prose
        content={text(props.text)}
        className={cn("min-w-0 text-sm", TONE_TEXT[tone(props.tone)])}
      />
    </div>
  );
}

// workaround:genui/lazy-markdown-height begin
/** Where a new line starts whatever the width: after a blank line, and at a list's next item. */
const PROSE_BREAK = /\n\s*\n|\n(?=\s*(?:[-*+]|\d+[.)])\s)/;

/** A paragraph's words, without the marks and link addresses BB's Markdown doesn't draw. */
function proseWords(paragraph: string): string {
  return paragraph.replace(/\[([^[\]]*)\]\([^()]*\)/g, "$1").replace(/\*\*|`/g, "");
}

/**
 * Holds a text's place while BB's Markdown loads: the browser wraps its words at the same
 * width and type size. Each paragraph is a `<p>` with BB's own margins, so a caller's `[&_p]`
 * classes size it too, and it carries BB's own mark, so a theme that sizes a reply's Markdown
 * sizes it alike. The words are drawn from an attribute, so the page's text has them once.
 * It is hidden once loaded rather than shown while busy, so a caller's `line-clamp` keeps its display.
 */
const ProseSkeleton = memo(function ProseSkeleton({
  content,
  className,
}: {
  content: string;
  className: string;
}) {
  return (
    <Skeleton
      aria-hidden
      data-markdown-preview=""
      className={cn(
        "[overflow-wrap:break-word]",
        className,
        "select-none text-transparent peer-not-aria-busy/prose:hidden",
      )}
    >
      {content
        .trim()
        .split(PROSE_BREAK)
        .map((paragraph, index) => (
          // Paragraphs have no name but their place.
          <p
            key={index}
            data-prose={proseWords(paragraph)}
            className="mb-2 mt-0 before:content-[attr(data-prose)] last:mb-0"
          />
        ))}
    </Skeleton>
  );
});
// workaround:genui/lazy-markdown-height end

/** Text written as Markdown, drawn by BB. */
// workaround:genui/lazy-markdown-height begin
// The only place GenUI draws BB's Markdown (markdown-import.test.ts): BB renders an empty busy
// div until its Markdown chunk loads, so every text shimmers in its own size until then.
// workaround:genui/lazy-markdown-height end
export function Prose({
  content,
  className,
  // workaround:genui/lazy-markdown-height begin
  placeholder,
  // workaround:genui/lazy-markdown-height end
}: {
  content: string;
  className: string;
  // workaround:genui/lazy-markdown-height begin
  /** Shown until the chunk loads when `content` draws something other than its words. */
  placeholder?: ReactNode;
  // workaround:genui/lazy-markdown-height end
}) {
  return (
    <>
      <Markdown
        content={content}
        className={cn(
          // workaround:genui/lazy-markdown-height begin
          "peer/prose aria-busy:hidden",
          // workaround:genui/lazy-markdown-height end
          className,
        )}
      />
      {/* workaround:genui/lazy-markdown-height begin */}
      {placeholder === undefined ? (
        <ProseSkeleton content={content} className={className} />
      ) : (
        <div className="peer-not-aria-busy/prose:hidden">{placeholder}</div>
      )}
      {/* workaround:genui/lazy-markdown-height end */}
    </>
  );
}

export function Metric({ props }: { props: Props }) {
  const note = optionalText(props.note);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="truncate text-xs text-muted-foreground" title={text(props.label)}>
        {text(props.label)}
      </span>
      <span
        className={cn(
          "min-w-0 truncate text-xl font-semibold leading-7 tracking-[-0.02em] tabular-nums",
          TONE_TEXT[tone(props.tone)] || "text-foreground",
        )}
        title={text(props.value)}
      >
        {text(props.value)}
      </span>
      {note === null ? null : (
        <span className="text-xs leading-4 text-muted-foreground">{note}</span>
      )}
    </div>
  );
}

/**
 * A status. Standalone it is a small tinted pill; in a table cell, where
 * models put whole verdict sentences, it is a colored dot before plain text.
 */
export function Badge({ props }: { props: Props }) {
  const inTable = useContext(InTableContext);
  const toneName = tone(props.tone);
  const label = text(props.text);
  if (inTable) {
    return (
      <span className="flex min-w-0 items-start gap-2 leading-5 text-foreground">
        <StatusDot size="sm" tone={TONE_STATUS_DOT[toneName]} className="mt-[7px]" />
        {/* A status stays on one line at any length; the cap keeps a long one from
            widening its column, and the title holds the whole of it. */}
        <span className="block min-w-0 max-w-48 truncate" title={label}>
          {label}
        </span>
      </span>
    );
  }
  return (
    <BadgeView
      variant={TONE_BADGE[toneName]}
      title={label}
      className="w-fit max-w-full self-start font-medium"
    >
      {label}
    </BadgeView>
  );
}

export function File({ props }: { props: Props }) {
  const { openFile } = useUiRuntime();
  const path = text(props.path);
  const line = finiteNumber(props.line);
  const label = line === null ? path : `${path}:${line}`;
  const content = (
    <>
      <Icon name="FileText" className="size-3.5 shrink-0" />
      <span className="truncate" title={label}>
        {label}
      </span>
    </>
  );
  if (openFile === null) {
    return (
      <span className="inline-flex w-fit max-w-full items-center gap-1 self-start font-mono text-xs text-muted-foreground">
        {content}
      </span>
    );
  }
  return (
    <WithTooltip tip={`Open ${label}`}>
      <button
        type="button"
        onClick={async () => {
          if (!(await openFile(path))) toast.error(`Couldn't open ${path}`);
        }}
        className="inline-flex w-fit max-w-full cursor-pointer items-center gap-1 self-start rounded-sm font-mono text-xs text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        {content}
      </button>
    </WithTooltip>
  );
}

export function Progress({ props }: { props: Props }) {
  const fill = useEntrance<HTMLDivElement>(GROW_X);
  const value = finiteNumber(props.value) ?? 0;
  const explicitMax = finiteNumber(props.max);
  const max = explicitMax ?? 100;
  const ratio = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
  const label = optionalText(props.label);
  const toneName = tone(props.tone);
  const readout =
    explicitMax === null
      ? `${Math.round(ratio * 100)}%`
      : `${formatNumber(value)}/${formatNumber(explicitMax)}`;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex items-baseline justify-between gap-3 text-xs leading-4">
        <span className="truncate text-muted-foreground" title={label ?? undefined}>
          {label}
        </span>
        <span className="shrink-0 font-medium tabular-nums text-foreground">{readout}</span>
      </div>
      <ProgressBar
        aria-label={label ?? undefined}
        value={value}
        max={max}
        indicatorRef={fill}
        indicatorClassName={
          toneName === "neutral"
            ? "bg-[var(--color-timeline-accent,var(--primary))]"
            : TONE_DOT[toneName]
        }
        indicatorStyle={{ transitionTimingFunction: EASE_OUT_EXPO }}
      />
    </div>
  );
}

/** A check drawn in currentColor; host icon names are not guaranteed. */
export function CheckMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={className}>
      <path
        d="M3.5 8.5l3 3 6-7"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

type StepStatus = "done" | "current" | "todo" | "blocked";

const STEP_MARKER: Record<StepStatus, string> = {
  done: "bg-success/12 text-success",
  current: INFO_WASH,
  todo: "bg-surface-recessed text-muted-foreground",
  blocked: "bg-destructive/10 text-destructive",
};

function Step({
  index,
  title,
  detail,
  status,
  last,
}: {
  index: number;
  title: string;
  detail: string | null;
  status: StepStatus;
  last: boolean;
}) {
  const ref = useEntrance<HTMLLIElement>(RISE);
  return (
    <li ref={ref} className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-3">
      <div className="flex flex-col items-center">
        <span
          className={cn(
            "flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums",
            STEP_MARKER[status],
          )}
        >
          {status === "done" ? (
            <CheckMark className="size-3" />
          ) : status === "blocked" ? (
            "!"
          ) : (
            index + 1
          )}
        </span>
        {last ? null : (
          <span
            aria-hidden
            className={cn("my-1 w-px flex-1", status === "done" ? "bg-success/40" : "bg-border")}
          />
        )}
      </div>
      <div className={cn("flex min-w-0 flex-col gap-1", !last && "pb-3")}>
        <span
          className={cn(
            "text-sm leading-5",
            status === "current" && "font-medium",
            status === "todo" ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {title}
          {status === "blocked" ? (
            <span className="ml-2 text-xs text-destructive">Blocked</span>
          ) : null}
        </span>
        {detail === null ? null : (
          <span className="text-xs leading-4 text-muted-foreground">{detail}</span>
        )}
      </div>
    </li>
  );
}

/** A vertical stepper: numbered markers joined by a line, colored by status. */
export function Steps({ props }: { props: Props }) {
  const items = list(props.items);
  return (
    <ol className="m-0 flex min-w-0 list-none flex-col p-0">
      {items.map((item, index) => {
        // A bare string is a step with only a title.
        const fields: Readonly<Record<string, unknown>> = isObject(item) ? item : { title: item };
        const status = stepStatus(fields.status);
        return (
          <Step
            key={index}
            index={index}
            title={text(fields.title)}
            detail={optionalText(fields.detail)}
            status={status}
            last={index === items.length - 1}
          />
        );
      })}
    </ol>
  );
}

/** What a component can't use, in its place. Nothing while its call is still arriving: the rest may be on its way. */
export function ErrorLine({ message, title }: { message: string; title?: string }) {
  if (useContext(HalfWrittenContext)) return null;
  return (
    // Wraps rather than truncates: the recovery is often in the second half, and a phone has no hover.
    <p title={title} className="m-0 text-xs text-destructive [overflow-wrap:anywhere]">
      {message}
    </p>
  );
}

/** What says that a component has nothing in it: a shimmer of `className`'s size while the block is still being written. */
export function EmptyState({
  className = "h-5 w-2/3",
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const streaming = useContext(StreamingContext);
  const halfWritten = useContext(HalfWrittenContext);
  if (!streaming && !halfWritten) return children;
  return <Loading label="Loading" className={className} />;
}

/** Components that take one line of text; anything else waits as a block. */
const LINE_SIZED: Partial<Record<string, true>> = {
  Text: true,
  Badge: true,
  Metric: true,
  Icon: true,
  Progress: true,
  Sparkline: true,
  Button: true,
  File: true,
  KeyValue: true,
};

/**
 * In place of a component whose file is still being read: a quiet shape about
 * its size, never a message. The block's remembered height (LiveUi) keeps the
 * reply from growing when the file arrives.
 */
export function LoadingPlaceholder({
  path,
  component,
}: {
  path: string;
  component: string | null;
}) {
  const name = path.split("/").pop() ?? path;
  return (
    <Loading
      label={`Loading ${name}`}
      className={
        component !== null && LINE_SIZED[component] === true
          ? "h-5 w-2/3"
          : "h-24 w-full rounded-lg"
      }
    />
  );
}
