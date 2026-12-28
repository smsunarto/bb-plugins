import { useContext, useId, useRef, useState, type ReactNode } from "react";
import { componentSpec } from "../../core/catalog";
import { sameCaption, sourceCaption } from "../../core/source";
import type { UiNode } from "../../core/types";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { Icon } from "@bb-plugins/ui/icon";
import { Separator } from "@bb-plugins/ui/separator";
import { Tabs as TabsRoot, TabsContent, TabsList, TabsTrigger } from "@bb-plugins/ui/tabs";
import { cn } from "@/lib/utils";
import { RenderNode, RenderNodes } from "../render";
import { CardDepthContext, SectionTitleContext, useUiRuntime } from "../runtime";
import { CardShare } from "../share";
import { finiteNumber, list, nodes, optionalText, text, type Props } from "../values";
import { RISE, SMOOTH_HEIGHT_CLASS, useEntrance, useSmoothHeight, type Entrance } from "./motion";
import { SourceLine } from "./source";

/** The frame enters at once; only its rows and items are staggered. */
const FRAME: Entrance = { ...RISE, stagger: false };

function CardTitle({ title, nested }: { title: string | null; nested: boolean }) {
  if (title === null || title === "") return null;
  return (
    <h3
      title={title}
      className={cn(
        // BB themes may balance Markdown headings, overriding truncate.
        "m-0 min-w-0 truncate text-nowrap! text-foreground",
        nested ? "text-sm font-medium leading-5" : "text-[17px] font-semibold leading-6 tracking-[-0.01em]",
      )}
    >
      {title}
    </h3>
  );
}

/**
 * The outermost Card sits unframed in the reply. A Card inside it is a
 * flat recessed tile (option cards, grouped sections): never a box in a box.
 */
export function Card({ props }: { props: Props }) {
  const depth = useContext(CardDepthContext);
  const { threadId } = useUiRuntime();
  const rise = useEntrance<HTMLElement>(FRAME);
  const { outer, inner } = useSmoothHeight<HTMLElement, HTMLDivElement>();
  const title = optionalText(props.title);
  const childNodes = nodes(props.children);
  const children = <RenderNodes nodes={childNodes} />;
  if (depth > 0) {
    return (
      <CardDepthContext value={depth + 1}>
        <section className="flex min-w-0 flex-1 flex-col gap-3 rounded-lg bg-surface-recessed px-4 py-3 text-sm text-foreground [&>[data-button-group]:last-child]:mt-auto">
          <CardTitle title={title} nested />
          {children}
        </section>
      </CardDepthContext>
    );
  }
  // The frame rises in once and glides to each new height as content streams in.
  return (
    <CardDepthContext value={depth + 1}>
      <section
        ref={(element) => {
          rise.current = element;
          outer.current = element;
        }}
        className={cn(
          "min-w-0 text-sm text-foreground",
          SMOOTH_HEIGHT_CLASS,
        )}
      >
        <div ref={inner} className="flex min-w-0 flex-col gap-4">
          <CardShare
            title={title}
            threadId={threadId}
            heading={<CardTitle title={title} nested={false} />}
          >
            {children}
          </CardShare>
        </div>
      </section>
    </CardDepthContext>
  );
}

/** Controls with a natural width keep it instead of stretching to a column. */
const INTRINSIC_WIDTH: Partial<Record<UiNode["type"], true>> = {
  Button: true,
  Badge: true,
  File: true,
  Icon: true,
  Toggle: true,
};

/** One cell of a Row: rises in with its siblings the first time it appears. */
function RowItem({ className, children }: { className: string; children: ReactNode }) {
  const ref = useEntrance<HTMLDivElement>(RISE);
  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
}

export function Row({ props }: { props: Props }) {
  const children = nodes(props.children);
  // A row of metrics is a stat strip: an even grid that reflows by width.
  if (children.length > 1 && children.every((child) => child.type === "Metric")) {
    // Metrics read from one file (or given one source) name it once, under the strip.
    const captions = children.map((child) => sourceCaption(child.props));
    const shared = captions[0] !== null && captions.every((caption) => sameCaption(caption, captions[0])) ? captions[0] : null;
    // One shape with or without the line, so the strip never remounts when it appears.
    return (
      <div className="flex min-w-0 flex-col gap-2">
        <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(7.5rem,1fr))] gap-x-6 gap-y-4">
          {children.map((child) => (
            <RowItem key={child.key} className="min-w-0">
              <RenderNode node={child} captioned={shared === null} />
            </RowItem>
          ))}
        </div>
        {shared === null ? null : <SourceLine caption={shared} />}
      </div>
    );
  }
  // A row of buttons is one set of choices: grouped, it folds into a single
  // "sent" line once answered instead of one per button.
  if (children.length > 0 && children.every((child) => child.type === "Button")) {
    return <RenderNodes nodes={children} />;
  }
  return (
    <div className="flex min-w-0 flex-wrap items-start gap-x-5 gap-y-4">
      {children.map((child) => (
        <RowItem
          key={child.key}
          className={
            INTRINSIC_WIDTH[child.type]
              ? "flex max-w-full flex-none flex-col"
              : "flex min-w-[10rem] flex-1 flex-col self-stretch"
          }
        >
          <RenderNode node={child} />
        </RowItem>
      ))}
    </div>
  );
}

export function Stack({ props }: { props: Props }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <RenderNodes nodes={nodes(props.children)} />
    </div>
  );
}

/** The grid's `gap-3`, which its column math subtracts. */
const TILE_GAP = "0.75rem";

/**
 * Tiles on an even grid. Without `columns` it fits as many ~10rem tiles as
 * the container holds; with `columns` it uses that many where they fit and
 * fewer on narrow containers (each column stays at least 8rem).
 */
export function Grid({ props }: { props: Props }) {
  const children = nodes(props.children);
  const requested = finiteNumber(props.columns);
  const columns = requested === null ? null : Math.min(6, Math.max(1, Math.round(requested)));
  if (children.length === 0) return null;
  const template =
    columns === null
      ? "repeat(auto-fit,minmax(min(10rem,100%),1fr))"
      : `repeat(auto-fill,minmax(max(min(8rem,100%),calc((100% - ${columns - 1} * ${TILE_GAP}) / ${columns})),1fr))`;
  return (
    <div className="grid min-w-0 gap-3" style={{ gridTemplateColumns: template }}>
      {children.map((child) => (
        // Cards stretch so a row of tiles shares one height.
        <RowItem key={child.key} className="flex min-w-0 flex-col [&>section]:flex-1">
          <RenderNode node={child} />
        </RowItem>
      ))}
    </div>
  );
}

function isEvidence(node: UiNode): boolean {
  // A block still loading its file is already the block it will be.
  const type = node.type === "Loading" ? node.props.component : node.type;
  // Layout with no words of its own: what it holds decides.
  if (node.type === "Row" || node.type === "Stack" || node.type === "Grid") return onlyEvidence(nodes(node.props.children));
  return type !== null && componentSpec(type)?.evidence === true;
}

/** Nothing but evidence (catalog `evidence`), or evidence beside a block that failed to draw. */
function onlyEvidence(children: readonly UiNode[]): boolean {
  return children.some(isEvidence) && children.every((child) => child.type === "Error" || isEvidence(child));
}

const SECTION_TITLE = "text-sm font-medium leading-5 text-foreground";

/**
 * A disclosure: closed unless `open`; its body mounts on first open and glides
 * open and shut. Around only evidence it folds nothing: the title is a plain
 * heading over the open content, because a finished reply shows its proof.
 */
export function Details({ props }: { props: Props }) {
  const id = useId();
  const children = nodes(props.children);
  const section = onlyEvidence(children);
  const requested = props.open === true;
  const [open, setOpen] = useState(requested || section);
  // A streamed or re-evaluated `open` wins over the last click.
  const [lastRequested, setLastRequested] = useState(requested);
  if (requested !== lastRequested) {
    setLastRequested(requested);
    setOpen(requested);
  }
  // Prose streaming in after the evidence makes this a fold again: it stays open, so nothing on screen goes.
  if (section && !open) setOpen(true);
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const { outer, inner } = useSmoothHeight<HTMLDivElement, HTMLDivElement>();
  // Until the first child arrives it is neither: a title drawn as one would shift into the other.
  if (children.length === 0) return null;
  return (
    <Collapsible open={open} onOpenChange={setOpen} asChild>
    <div ref={outer} className={cn("min-w-0", section && "not-first:pt-2", SMOOTH_HEIGHT_CLASS)}>
      <div ref={inner} className="flex min-w-0 flex-col">
        {section ? (
          // BB themes may balance Markdown headings, overriding truncate.
          <h4 id={`${id}-summary`} title={text(props.title)} className={cn("m-0 min-w-0 truncate text-nowrap!", SECTION_TITLE)}>
            {text(props.title)}
          </h4>
        ) : (
          <CollapsibleTrigger
            id={`${id}-summary`}
            className={cn("group flex w-full min-w-0 cursor-pointer items-start gap-1 rounded-sm text-left max-md:min-h-11 pointer-coarse:min-h-11 touch-manipulation max-md:items-center pointer-coarse:items-center focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring", SECTION_TITLE)}
          >
            <Icon
              name="ChevronRight"
              aria-hidden
              className={cn(
                "mt-[3px] size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-hover:text-foreground motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
            <span className="min-w-0 flex-1 truncate" title={text(props.title)}>
              {text(props.title)}
            </span>
          </CollapsibleTrigger>
        )}
        {/* Kept mounted once opened (forceMount), so a closed body keeps its state; hidden while closed. */}
        <CollapsibleContent
          forceMount
          role="region"
          aria-labelledby={`${id}-summary`}
          className={cn("min-w-0 flex-col gap-3", section ? "pt-2" : "pl-[18px] pt-3", open ? "flex" : "hidden")}
        >
          <SectionTitleContext value={section}>{mounted ? <RenderNodes nodes={children} /> : null}</SectionTitleContext>
        </CollapsibleContent>
      </div>
    </div>
    </Collapsible>
  );
}

export function Divider() {
  return <Separator className="w-full shrink-0" />;
}

/**
 * Tabs over one panel per label. Every panel stays mounted (the inactive ones
 * hidden), so switching keeps their state and never replays their entrance;
 * the panel area glides between heights.
 */
export function Tabs({ props }: { props: Props }) {
  const interactionScope = useRef<HTMLDivElement>(null);
  const { outer, inner } = useSmoothHeight<HTMLDivElement, HTMLDivElement>(interactionScope);
  const [selected, setSelected] = useState(0);
  const panels = nodes(props.children);
  const labels = list(props.labels).map(text);
  const count = Math.max(labels.length, panels.length);
  // A streaming spec can shrink the tab count for a moment.
  const active = Math.min(selected, count - 1);

  return (
    <TabsRoot
      ref={interactionScope}
      value={String(active)}
      onValueChange={(value) => setSelected(Number(value))}
      className="flex min-w-0 flex-col gap-3"
    >
      <TabsList className="max-w-full justify-start self-start max-md:h-auto pointer-coarse:h-auto overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {Array.from({ length: count }, (_, index) => (
          // Each tab is capped and ends in "…", so a long name never hides the next tab;
          // several tabs still scroll sideways.
          <TabsTrigger
            key={index}
            value={String(index)}
            title={labels[index] || undefined}
            className="max-w-48 flex-none text-[13px] max-md:h-11 max-md:min-w-11 pointer-coarse:h-11 pointer-coarse:min-w-11"
          >
            <span className="min-w-0 truncate">{labels[index] || `Tab ${index + 1}`}</span>
          </TabsTrigger>
        ))}
      </TabsList>
      <div ref={outer} className={cn("min-w-0", SMOOTH_HEIGHT_CLASS)}>
        <div ref={inner} className="min-w-0">
          {Array.from({ length: count }, (_, index) => (
            <TabsContent
              // Panels are positional, like their labels.
              key={index}
              value={String(index)}
              // Every panel stays mounted (hidden while inactive): switching keeps its state and never replays its entrance.
              forceMount
              className={cn("mt-0 min-w-0 flex-col gap-3", index === active ? "flex" : "hidden")}
            >
              {panels[index] === undefined ? null : <RenderNode node={panels[index]} />}
            </TabsContent>
          ))}
        </div>
      </div>
    </TabsRoot>
  );
}
