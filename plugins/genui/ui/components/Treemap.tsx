// Sizes as a squarified treemap: where the bytes of a bundle, a disk or a
// budget go. Two levels at a time, each top-level group in its own colour
// with its name strip, the biggest tiles labelled with name, size and share;
// a group zooms in on click and a breadcrumb leads back. The list view (a
// toggle, and always the screen-reader version) has the same level sorted by
// size.
import { Fragment, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@bb-plugins/ui/breadcrumb";
import { Button } from "@bb-plugins/ui/button";
import { Progress } from "@bb-plugins/ui/progress";
import { cn } from "@/lib/utils";
import { formatAmount, formatShare } from "../../core/perf-units";
import { findNode, GROUP_HEADER, layoutTreemap, readTreemap, shownTrail, trail, type Tile, type TreeNode } from "../../core/treemap";
import { ACCENT, optionalText, type Props } from "../values";
import { ErrorLine } from "./display";
import { FOCUS_RING } from "./inputs";
import { RISE, useEntrance } from "./motion";
import { Frame, Heading, Quiet, Segmented } from "./kit";

/** List rows shown before "Show N more". */
const LIST_PAGE = 50;

type View = "map" | "list";

const VIEWS = [
  { value: "map", label: "Map" },
  { value: "list", label: "List" },
] as const;

export function Treemap({ props }: { props: Props }) {
  const unit = optionalText(props.unit);
  const read = useMemo(() => readTreemap(props.items, unit), [props.items, unit]);
  if (!read.ok) return <ErrorLine message={read.error} />;
  return (
    <Frame label="Treemap">
      <TreemapView root={read.treemap.root} unit={read.treemap.unit} ignored={read.treemap.ignored} />
    </Frame>
  );
}

/**
 * Group colours, largest group first: the accent, then hues far apart from it
 * and each other. Groups past these share a neutral grey, so the biggest
 * groups stay telling apart instead of every colour repeating pale.
 */
const GROUP_COLORS = [
  ACCENT,
  "var(--success)",
  "var(--warning)",
  "var(--attention)",
  "color-mix(in oklab, var(--color-timeline-accent, var(--primary)) 50%, var(--success))",
  "color-mix(in oklab, var(--warning) 45%, var(--destructive))",
] as const;

/**
 * A group's colour mixed into the page so labels stay readable. Mixed in
 * oklab, not oklch: a hue mixed with white in oklch drifts (blue turns lilac,
 * green peach) where the page's white has no hue.
 */
function tint(group: number, amount: number): string {
  const color = group < GROUP_COLORS.length ? GROUP_COLORS[group] : "var(--muted-foreground)";
  return `color-mix(in oklab, ${color} ${group < GROUP_COLORS.length ? amount : Math.round(amount * 0.6)}%, var(--background))`;
}

/** Width an ancestor crumb keeps beside the current level, in CSS px: its 1.5rem floor, a separator and two gaps. */
const CRUMB_ROOM = 24 + 8 + 8;

/** A level's name in the trail; the root of unnamed paths reads "All". */
function crumbName(node: TreeNode): string {
  return node.name === "" ? "All" : node.name;
}

function TreemapView({ root, unit, ignored }: { root: TreeNode; unit: string | null; ignored: number }) {
  const [view, setView] = useState<View>("map");
  const [zoom, setZoom] = useState(root.path);
  const [picked, setPicked] = useState<string | null>(null);
  // A path that left the data (the spec changed) falls back to the root.
  const current = findNode(root, zoom) ?? root;
  const crumbs = trail(root, current.path);
  const go = (path: string) => {
    setZoom(path);
    setPicked(null);
  };
  if (root.value <= 0) return <Quiet>Nothing to show{ignored > 0 ? ` (${ignored} items without a name or a positive size)` : ""}.</Quiet>;
  const pickedNode = picked === null ? null : findNode(root, picked);
  return (
    <>
      <Heading
        title={
          <Breadcrumb aria-label="Treemap level" className="min-w-0">
            <BreadcrumbList className="min-w-0 items-baseline gap-x-1 gap-y-0 text-[length:inherit] sm:gap-x-1">
              {shownTrail(crumbs).map((step, index, steps) => {
                const last = index === steps.length - 1;
                // Room the ancestors keep beside the current level: each one's 1.5rem floor, its separator and gaps.
                const reserve = (steps.length - 1) * CRUMB_ROOM;
                const name = step.kind === "gap" ? "…" : crumbName(step.node);
                const full = step.kind === "gap" ? step.hidden.map(crumbName).join(" › ") : name;
                return (
                  <Fragment key={`${step.kind}:${step.node.path}`}>
                    <BreadcrumbItem
                      // The current level keeps its whole width, up to what the ancestors need beside it.
                      // The ancestors (a long root included) share the rest equally, each up to its own
                      // width and down to 1.5rem, and end in "…".
                      className={last ? "min-w-[3rem] shrink-0" : step.kind === "gap" ? "shrink-0" : "min-w-[1.5rem] max-w-max flex-1"}
                      style={last ? { maxWidth: `calc(100% - ${reserve}px)` } : undefined}
                    >
                      {last ? (
                        <BreadcrumbPage className="truncate font-[inherit]" title={name}>
                          {name}
                        </BreadcrumbPage>
                      ) : (
                        <BreadcrumbLink asChild>
                          <Button
                            type="button"
                            variant="link"
                            size="sm"
                            aria-label={step.kind === "gap" ? `Up to ${crumbName(step.node)}` : undefined}
                            onClick={() => go(step.node.path)}
                            className="h-auto min-w-0 shrink p-0 text-[length:inherit] font-normal text-muted-foreground hover:text-foreground"
                          >
                            <span className="min-w-0 truncate" title={full}>{name}</span>
                          </Button>
                        </BreadcrumbLink>
                      )}
                    </BreadcrumbItem>
                    {last ? null : <BreadcrumbSeparator className="font-normal">›</BreadcrumbSeparator>}
                  </Fragment>
                );
              })}
            </BreadcrumbList>
          </Breadcrumb>
        }
        meta={[
          formatAmount(current.value, unit),
          current === root ? null : `${formatShare(current.value, root.value)} of ${root.name === "" ? "all" : root.name}`,
          `${current.children.length} ${current.children.length === 1 ? "item" : "items"}`,
          ignored > 0 ? `${ignored} unreadable left out` : null,
        ]
          .filter((part) => part !== null)
          .join(" · ")}
        aside={<Segmented label="View" value={view} options={VIEWS} onChange={setView} />}
      />
      {view === "map" ? (
        <>
          <MapView node={current} total={current.value} unit={unit} onZoom={go} onPick={setPicked} picked={picked} />
          <p aria-live="polite" className="m-0 h-5 truncate text-xs leading-5 text-muted-foreground">
            {pickedNode !== null ? (
              <>
                <span className="font-medium text-foreground">{pickedNode.path.split("/").slice(crumbs.length - 1).join("/") || pickedNode.name}</span>
                {` · ${formatAmount(pickedNode.value, unit)} · ${formatShare(pickedNode.value, current.value)}`}
              </>
            ) : current.children.some((child) => child.children.length > 0) ? (
              "Click a group to zoom in; the list view has every item."
            ) : (
              "The list view has every item, largest first."
            )}
          </p>
          <div className="sr-only focus-within:not-sr-only">
            <ListView node={current} unit={unit} onZoom={go} />
          </div>
        </>
      ) : (
        <ListView node={current} unit={unit} onZoom={go} />
      )}
    </>
  );
}

/**
 * A ref and the element's content box, kept current by a
 * ResizeObserver; 0 × 0 until measured. The map's height comes from CSS
 * (container queries), so it is read, never set.
 */
function useBox<T extends HTMLElement>() {
  const [box, setBox] = useState({ width: 0, height: 0 });
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect !== undefined) setBox((previous) => (previous.width === rect.width && previous.height === rect.height ? previous : { width: rect.width, height: rect.height }));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, box] as const;
}

function MapView({
  node,
  total,
  unit,
  onZoom,
  onPick,
  picked,
}: {
  node: TreeNode;
  total: number;
  unit: string | null;
  onZoom: (path: string) => void;
  onPick: (path: string | null) => void;
  picked: string | null;
}) {
  const [ref, { width, height }] = useBox<HTMLDivElement>();
  const rise = useEntrance<HTMLDivElement>(RISE);
  const layout = useMemo(() => (width > 0 && height > 0 ? layoutTreemap(node, width, height) : { tiles: [] }), [node, width, height]);
  return (
    // The map is the sighted view; the list beside it is what assistive tech reads.
    <div ref={rise} aria-hidden className="min-w-0">
      <div ref={ref} className="relative h-64 w-full min-w-0 select-none overflow-hidden rounded-lg @md:h-80">
        {layout.tiles.map((tile) => (
          <TileView key={tile.node.path} tile={tile} total={total} unit={unit} onZoom={onZoom} onPick={onPick} picked={picked === tile.node.path} />
        ))}
      </div>
    </div>
  );
}

function TileView({
  tile,
  total,
  unit,
  onZoom,
  onPick,
  picked,
}: {
  tile: Tile;
  total: number;
  unit: string | null;
  onZoom: (path: string) => void;
  onPick: (path: string | null) => void;
  picked: boolean;
}) {
  const { node, level, group, folded } = tile;
  const holder = level === 1 && node.children.length > 0 && folded === 0 && tile.w >= 64 && tile.h >= 48;
  const zoomable = node.children.length > 0 && folded === 0;
  const showName = tile.w >= 40 && tile.h >= 16;
  const showSize = tile.w >= 56 && (holder ? false : tile.h >= 34);
  const size = `${formatAmount(node.value, unit)} · ${formatShare(node.value, total)}`;
  return (
    <div
      onClick={(event) => {
        event.stopPropagation();
        if (zoomable) onZoom(node.path);
        else onPick(picked ? null : node.path);
      }}
      title={`${node.name} · ${size}${zoomable ? " · click to zoom in" : ""}`}
      className={cn(
        "absolute overflow-hidden rounded-[3px] transition-[filter] duration-150 hover:brightness-[0.96] dark:hover:brightness-[1.12]",
        zoomable || folded === 0 ? "cursor-pointer" : "cursor-default",
        picked && "ring-2 ring-inset ring-foreground/70",
      )}
      style={{
        left: tile.x + 1,
        top: tile.y + 1,
        width: Math.max(0, tile.w - 2),
        height: Math.max(0, tile.h - 2),
        background: holder ? tint(group, 14) : folded > 0 ? tint(group, level === 1 ? 10 : 18) : tint(group, level === 1 ? 34 : 30),
      }}
    >
      {showName ? (
        <div className={cn("flex min-w-0 flex-col px-1", holder ? "h-[18px] justify-center" : "pt-1")} style={holder ? { height: GROUP_HEADER } : undefined}>
          <span className={cn("truncate text-[11px] leading-4 text-foreground", (level === 1 || zoomable) && "font-medium", folded > 0 && "text-muted-foreground")}>
            {node.name}
            {holder ? <span className="font-normal text-muted-foreground"> · {size}</span> : null}
          </span>
          {showSize ? <span className="truncate text-[10.5px] leading-4 tabular-nums text-muted-foreground" title={size}>{size}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

function ListView({ node, unit, onZoom }: { node: TreeNode; unit: string | null; onZoom: (path: string) => void }) {
  const [shown, setShown] = useState(LIST_PAGE);
  const largest = node.children[0]?.value ?? 0;
  const rest = node.children.length - shown;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <ol aria-label={`${node.name === "" ? "All" : node.name}, by size`} className="m-0 flex min-w-0 list-none flex-col p-0">
        {node.children.slice(0, shown).map((child, index) => {
          const share = formatShare(child.value, node.value);
          const amount = formatAmount(child.value, unit);
          const name = (
            <span className="min-w-0 flex-1 truncate text-[13px] leading-5 text-foreground" title={child.path}>
              {child.name}
              {child.package ? <span className="ml-1 text-[10.5px] text-muted-foreground">package</span> : null}
            </span>
          );
          return (
            <li key={child.path} className="flex min-w-0 flex-col gap-1 border-b border-border/50 py-2 last:border-b-0">
              <div className="flex min-w-0 items-center gap-2">
                <span aria-hidden className="size-2 shrink-0 rounded-[2px]" style={{ background: tint(index, 70) }} />
                {child.children.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => onZoom(child.path)}
                    aria-label={`${child.name}: ${amount}, ${share}. Open its ${child.children.length} items`}
                    className={cn("flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-sm text-left hover:underline max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11 touch-manipulation", FOCUS_RING)}
                  >
                    {name}
                    <span aria-hidden className="shrink-0 text-xs text-muted-foreground">
                      ›
                    </span>
                  </button>
                ) : (
                  name
                )}
                <span className="shrink-0 text-xs tabular-nums text-foreground">{amount}</span>
                <span className="w-11 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{share}</span>
              </div>
              <Progress aria-hidden value={child.value} max={largest > 0 ? largest : 1} className="ml-4 h-1 w-auto" indicatorStyle={{ background: tint(index, 70) }} />
            </li>
          );
        })}
      </ol>
      {rest > 0 ? (
        <Button
          type="button"
          variant="link"
          size="sm"
          onClick={() => setShown((count) => count + LIST_PAGE)}
          className="h-auto w-fit p-0 font-normal text-muted-foreground hover:text-foreground max-md:min-h-11 pointer-coarse:min-h-11 max-md:min-w-11 pointer-coarse:min-w-11"
        >
          Show {Math.min(rest, LIST_PAGE)} more of {rest}
        </Button>
      ) : null}
    </div>
  );
}
