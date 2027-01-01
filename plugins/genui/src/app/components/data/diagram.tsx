// Clickable Mermaid nodes. BB draws the diagram (code.tsx's Diagram); this
// layer finds the drawn nodes named in `details` by their mermaid id and
// turns them into buttons, and opens the selected node's detail under the
// diagram, or in a popup over it in the full-screen view (DiagramViewer). The
// SVG belongs to BB's renderer and is replaced on every redraw (source
// toggle, theme change, streaming), so nodes are decorated with attributes
// only and re-found by a MutationObserver; events are delegated.
import {
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { useMediaQuery } from "@bb-plugins/ui/hooks/use-media-query";
import { Icon } from "@bb-plugins/ui/icon";
import { Loading } from "../kit/loading";
import { holdSideways } from "@bb-plugins/ui/sideways-scroll";
import { cn } from "@bb-plugins/ui/utils";
import type { Size } from "../../../core/components/evidence/compare";
import { RenderNodes } from "../../block/render";
import { useUiRuntime } from "../../block/runtime";
import {} from "../../block/values";
import { Prose } from "../content/display";
import { detailFor, mermaidNodeId, type DiagramDetail } from "../content/explain-logic";
import { FOCUS_RING } from "../kit/styles";
import { SMOOTH_HEIGHT_CLASS, useSmoothHeight } from "../kit/motion";
import { sketchPalette, type SketchPalette } from "./sketch";
import { diagramPicture } from "./diagramPicture";
import { FullScreen, ViewerButton, ZoomPane } from "../media/viewer";
import { IconButton } from "../kit/iconButton";
import { ACCENT, mix } from "../kit/colors";

/** The attribute that marks a decorated node; its value is the detail key. */
const NODE_ATTR = "data-genui-node";
const SELECTED_ATTR = "data-genui-selected";

/** Shapes of a node (not its label's backing rect), so tints show behind the text. */
const SHAPES = `:is(rect,polygon,circle,ellipse,path):not(.label *)`;

/**
 * Hand-drawn nodes (sketch.ts) are rough.js paths: the hachure fill is a path
 * stroked in the fill colour, the outline a path stroked in ink. Tints go on
 * the hachure, emphasis on the outline, in Excalidraw's colours for the theme
 * the diagram was drawn in (BB marks its dark theme with `html.dark`).
 */
function roughNodeCss(theme: string, colors: SketchPalette): string {
  const node = `${theme} [${NODE_ATTR}].rough-node`;
  const outline = `path[stroke="${colors.ink}"]`;
  const fill = `path:not([stroke="${colors.ink}"])`;
  return `
${node} ${outline}{stroke:${colors.link}!important;stroke-width:2px!important;transition:stroke-width 150ms}
${node} ${fill}{transition:stroke 150ms}
@media (hover:hover) and (pointer:fine){${node}:hover ${fill}{stroke:${colors.hover}!important}}
${node}[${SELECTED_ATTR}] ${fill}{stroke:${colors.selected}!important}
${node}[${SELECTED_ATTR}] ${outline}{stroke-width:3px!important}
${node}:focus-visible ${outline}{stroke-width:3.5px!important}`;
}

/**
 * Global, because the full-screen view shows a copy of the SVG outside this
 * component. Mermaid styles nodes by `#svg-id` selectors, so the
 * overrides need `!important`.
 */
const NODE_CSS = `
[${NODE_ATTR}]{cursor:pointer;outline:none;-webkit-tap-highlight-color:transparent}
[${NODE_ATTR}]:not(.rough-node) ${SHAPES}{stroke:${ACCENT}!important;transition:fill 150ms,stroke-width 150ms}
@media (hover:hover) and (pointer:fine){
[${NODE_ATTR}]:not(.rough-node):hover ${SHAPES}{fill:${mix(ACCENT, 12)}!important}
}
[${NODE_ATTR}]:not(.rough-node)[${SELECTED_ATTR}] ${SHAPES}{fill:${mix(ACCENT, 22)}!important;stroke-width:2px!important}
[${NODE_ATTR}]:not(.rough-node):focus-visible ${SHAPES}{stroke:var(--ring)!important;stroke-width:2.5px!important}
${roughNodeCss("html:not(.dark)", sketchPalette(false))}
${roughNodeCss("html.dark", sketchPalette(true))}
@media (prefers-reduced-motion:reduce){[${NODE_ATTR}] path,[${NODE_ATTR}] ${SHAPES}{transition:none}}
`;

/** Mermaid's SVG, not an icon: only diagrams carry a role description. */
export const DIAGRAM_SVG = "svg[aria-roledescription]";

interface Candidate {
  readonly element: SVGGElement;
  readonly id: string | null;
  readonly label: string;
}

/** Every drawn thing a detail may name: nodes, subgraphs and sequence participants. */
function candidates(svg: SVGSVGElement): Candidate[] {
  const found: Candidate[] = [];
  for (const element of svg.querySelectorAll<SVGGElement>("g.node, g.rough-node, g.cluster")) {
    const cluster = element.classList.contains("cluster");
    const labelElement = cluster ? element.querySelector(".cluster-label") : element;
    found.push({
      element,
      id: mermaidNodeId(element.id, svg.id, cluster),
      label: labelElement?.textContent?.replace(/\s+/g, " ").trim() ?? "",
    });
  }
  // Sequence diagrams draw each participant twice (top and bottom), named by its id.
  for (const rect of svg.querySelectorAll("rect.actor[name]")) {
    const group = rect.parentElement;
    if (group instanceof SVGGElement) {
      found.push({
        element: group,
        id: rect.getAttribute("name"),
        label: group.textContent?.trim() ?? "",
      });
    }
  }
  return found;
}

interface Decoration {
  /** Detail key → the node's visible label, for every detail drawn. */
  readonly labels: Readonly<Record<string, string>>;
}

const PART_BUTTONS = "(width < 48rem), (pointer: coarse)";

/** The fitted drawing can shrink a node below finger size. The part buttons
 * then own keyboard focus and accessible names. Tapping the drawing still
 * selects the same part, without a second focus stop for each node. */
function PartButtons({
  parts,
  waits,
  labels,
  selected,
  panelId,
  toggle,
  className,
}: {
  parts: readonly DiagramDetail[];
  /** The drawing, which names the parts, isn't there yet. */
  waits: boolean;
  labels: Readonly<Record<string, string>>;
  selected: string | null;
  panelId: string;
  toggle: (key: string) => void;
  className?: string;
}) {
  if (parts.length === 0) return null;
  return (
    <div
      className={cn(
        holdSideways,
        "flex min-w-0 shrink-0 flex-wrap gap-2 pt-3 max-md:flex-nowrap max-md:overflow-x-auto max-md:overflow-y-hidden pointer-coarse:flex-nowrap pointer-coarse:overflow-x-auto pointer-coarse:overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        className,
      )}
    >
      {parts.map(({ key }) =>
        waits ? (
          <Loading
            key={key}
            label="Loading a part of the diagram"
            className="h-5 w-20 shrink-0 rounded-full max-md:h-11 pointer-coarse:h-11"
          />
        ) : (
          <button
            key={key}
            type="button"
            title={labels[key] ?? key}
            aria-expanded={key === selected}
            aria-controls={panelId}
            onClick={() => toggle(key)}
            className={cn(
              "h-5 max-w-full shrink-0 cursor-pointer touch-manipulation truncate rounded-full px-2 text-xs transition-colors duration-150 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11",
              FOCUS_RING,
              key === selected
                ? "bg-foreground text-background"
                : "bg-surface-recessed text-muted-foreground hover:text-foreground",
            )}
          >
            {labels[key] ?? key}
          </button>
        ),
      )}
    </div>
  );
}

const NODE_BUTTON_ATTRS = ["tabindex", "role", "aria-label", "aria-expanded", "aria-controls"];

function clearNodeButton(element: SVGGElement) {
  for (const name of NODE_BUTTON_ATTRS) element.removeAttribute(name);
}

function clearDecoration(element: SVGGElement) {
  if (!element.hasAttribute(NODE_ATTR)) return;
  clearNodeButton(element);
  element.removeAttribute(NODE_ATTR);
  element.removeAttribute(SELECTED_ATTR);
}

function decorate(
  svg: SVGSVGElement,
  details: readonly DiagramDetail[],
  selected: string | null,
  panelId: string,
  buttons: boolean,
): Decoration {
  const labels: Record<string, string> = {};
  for (const { element, id, label } of candidates(svg)) {
    const detail = detailFor(details, id, label);
    if (detail === null) {
      clearDecoration(element);
      continue;
    }
    labels[detail.key] ??= label || detail.key;
    element.setAttribute(NODE_ATTR, detail.key);
    if (buttons) {
      clearNodeButton(element);
    } else {
      element.setAttribute("tabindex", "0");
      element.setAttribute("role", "button");
      element.setAttribute("aria-label", label || detail.key);
      element.setAttribute("aria-expanded", String(detail.key === selected));
      element.setAttribute("aria-controls", panelId);
    }
    if (detail.key === selected) element.setAttribute(SELECTED_ATTR, "");
    else element.removeAttribute(SELECTED_ATTR);
  }
  // BB marks the drawing as one image, which would hide these buttons from screen readers.
  const frame = svg.parentElement;
  if (Object.keys(labels).length > 0 && frame?.matches('[role="img"], [role="group"]')) {
    frame.setAttribute("role", buttons ? "img" : "group");
  }
  return { labels };
}

/** The decorated node an event came from, inside `root`. */
function nodeKey(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  return target.closest(`[${NODE_ATTR}]`)?.getAttribute(NODE_ATTR) ?? null;
}

function DetailBody({ detail }: { detail: DiagramDetail }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {detail.parts.map((part, index) =>
        typeof part === "string" ? (
          // Parts are positional; text and components alternate freely.
          <Prose
            key={index}
            content={part}
            className="min-w-0 text-sm [&>:first-child]:mt-0 [&>:last-child]:mb-0"
          />
        ) : (
          <RenderNodes key={index} nodes={[part]} />
        ),
      )}
    </div>
  );
}

/**
 * The diagram (`children`, BB's markdown rendering of it) with its detail
 * panel. Rendered inside the Diagram's frame.
 */
export function DiagramDetails({
  details,
  children,
}: {
  details: readonly DiagramDetail[];
  children: ReactNode;
}) {
  const panelId = useId();
  const buttons = useMediaQuery(PART_BUTTONS);
  const host = useRef<HTMLDivElement>(null);
  const interactionScope = useRef<HTMLDivElement>(null);
  const { outer, inner } = useSmoothHeight<HTMLDivElement, HTMLDivElement>(interactionScope);
  const [selected, setSelected] = useState<string | null>(null);
  const [labels, setLabels] = useState<Readonly<Record<string, string>>>({});
  /** BB draws the source instead of a picture when it can't draw it. */
  const [drawing, setDrawing] = useState<"waiting" | "drawn" | "failed">("waiting");
  const drawn = drawing === "drawn";
  const apply = useEffectEvent(() => {
    const root = host.current;
    if (root === null) return;
    const svg = root.querySelector<SVGSVGElement>(DIAGRAM_SVG);
    setDrawing(svg !== null ? "drawn" : root.querySelector("pre") !== null ? "failed" : "waiting");
    if (svg === null) return;
    const next = decorate(svg, details, selected, panelId, buttons).labels;
    setLabels((previous) => (JSON.stringify(previous) === JSON.stringify(next) ? previous : next));
  });

  // BB swaps the SVG on every redraw; decorate each new one.
  useLayoutEffect(() => {
    const root = host.current;
    if (root === null) return;
    let frame = 0;
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => apply());
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  // Mark the first drawing and keep it in sync between redraws.
  useLayoutEffect(() => apply(), [selected, details, buttons]);

  const toggle = (key: string) => setSelected((current) => (current === key ? null : key));
  const onClick = (event: MouseEvent) => {
    const key = nodeKey(event.target);
    if (key !== null) toggle(key);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const key = nodeKey(event.target);
    if (key === null) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggle(key);
    } else if (event.key === "Escape" && selected !== null) {
      event.preventDefault();
      setSelected(null);
    }
  };

  const detail = details.find((candidate) => candidate.key === selected) ?? null;
  // Details naming nothing drawn stay reachable as chips (a typo'd id, a diagram type without ids).
  const unmatched = drawn
    ? details.filter((candidate) => !Object.hasOwn(labels, candidate.key))
    : [];
  const title = detail === null ? "" : (labels[detail.key] ?? detail.key);

  return (
    <div ref={interactionScope} className="flex min-w-0 flex-col gap-2">
      <style href="genui-diagram-details" precedence="default">
        {NODE_CSS}
      </style>
      {/* Delegated: the nodes live in BB's SVG, which React does not render. */}
      {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- the nodes inside BB's drawing are the buttons */}
      <div ref={host} onClick={onClick} onKeyDown={onKeyDown} className="min-w-0">
        {children}
      </div>
      <div ref={outer} className={cn("min-w-0 border-t border-border", SMOOTH_HEIGHT_CLASS)}>
        <div ref={inner} className="flex min-w-0 flex-col">
          <PartButtons
            parts={buttons ? details : unmatched}
            waits={drawing === "waiting"}
            labels={labels}
            selected={selected}
            panelId={panelId}
            toggle={toggle}
          />
          <span aria-live="polite" className="sr-only">
            {detail === null ? "" : `Showing ${title}`}
          </span>
          <section
            id={panelId}
            aria-label={detail === null ? "Details" : title}
            className="min-w-0"
          >
            {detail === null ? (
              <p className="m-0 pt-3 text-xs leading-5 text-muted-foreground">
                {drawn && unmatched.length < details.length
                  ? "Select a highlighted part to see its details."
                  : "Select a part to see its details."}
              </p>
            ) : (
              <div key={detail.key} className="flex min-w-0 flex-col gap-2 pt-3">
                <div className="flex min-w-0 items-center justify-between gap-3">
                  <h4
                    className="m-0 min-w-0 truncate text-sm font-medium leading-5 text-foreground"
                    title={title}
                  >
                    {title}
                  </h4>
                  <IconButton label={`Close ${title}`} onClick={() => setSelected(null)}>
                    <Icon name="X" aria-hidden />
                  </IconButton>
                </div>
                <DetailBody detail={detail} />
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

const NO_DETAILS: readonly DiagramDetail[] = [];

/**
 * A diagram full screen: a copy of the drawn SVG (`markup`, at its natural
 * `size`), zoomed and panned like a picture, with BB's copy action. A node
 * with a detail opens it in a popup over the drawing, which folds to its
 * title; a tap elsewhere, Escape or its close button dismisses it and leaves
 * the diagram open.
 */
export function DiagramViewer({
  markup,
  size,
  source,
  details,
  onClose,
}: {
  markup: string;
  size: Size;
  source: string;
  details: readonly DiagramDetail[] | null;
  onClose: () => void;
}) {
  const { run } = useUiRuntime();
  const popupId = useId();
  const buttons = useMediaQuery(PART_BUTTONS);
  const drawing = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [folded, setFolded] = useState(false);
  const [labels, setLabels] = useState<Readonly<Record<string, string>>>({});
  const list = details ?? NO_DETAILS;

  useLayoutEffect(() => {
    const svg = drawing.current?.querySelector<SVGSVGElement>(DIAGRAM_SVG);
    if (svg === undefined || svg === null) return;
    const next = decorate(svg, list, selected, popupId, buttons).labels;
    setLabels((previous) => (JSON.stringify(previous) === JSON.stringify(next) ? previous : next));
  }, [markup, list, selected, popupId, buttons]);

  // For Annotate: the whole drawing on the viewer's own background, whatever part of it is on screen.
  const picture = async () => {
    const svg = drawing.current?.querySelector<SVGSVGElement>(DIAGRAM_SVG);
    const viewer = svg?.closest("dialog");
    if (!svg || !viewer) return null;
    try {
      return {
        ...(await diagramPicture(svg, size, getComputedStyle(viewer).backgroundColor)),
        alt: "Diagram",
      };
    } catch (cause) {
      toast.error(
        `Couldn't turn this diagram into a picture: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      return null;
    }
  };

  const pick = (key: string) => {
    setSelected((current) => (current === key ? null : key));
    setFolded(false);
  };
  const detail = list.find((candidate) => candidate.key === selected) ?? null;
  const title = detail === null ? "" : (labels[detail.key] ?? detail.key);

  return (
    <FullScreen
      label="Diagram"
      picture={picture}
      onClose={onClose}
      onKeyDown={(event) => {
        if (event.key === "Escape" && selected !== null) {
          event.preventDefault();
          setSelected(null);
        }
      }}
      actions={
        <ViewerButton
          label="Copy Mermaid source"
          onClick={() => void run([{ kind: "action", type: "copy", text: source }])}
        >
          <Icon name="Copy" />
        </ViewerButton>
      }
    >
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {buttons ? (
          <PartButtons
            waits={false}
            parts={list}
            labels={labels}
            selected={selected}
            panelId={popupId}
            toggle={pick}
            className="px-3"
          />
        ) : null}
        <ZoomPane content={size} onBackdropTap={() => setSelected(null)}>
          {/* Delegated: the nodes live in the copied SVG, which React does not render. */}
          {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- the nodes inside it are the buttons */}
          <div
            ref={drawing}
            onClick={(event) => {
              const key = nodeKey(event.target);
              if (key === null) setSelected(null);
              else pick(key);
            }}
            onKeyDown={(event) => {
              const key = nodeKey(event.target);
              if (key === null || (event.key !== "Enter" && event.key !== " ")) return;
              event.preventDefault();
              pick(key);
            }}
            className="size-full [&>svg]:block [&>svg]:size-full [&>svg]:max-w-none"
            dangerouslySetInnerHTML={{ __html: markup }}
          />
        </ZoomPane>
        {detail === null ? null : (
          <Collapsible
            key={detail.key}
            open={!folded}
            onOpenChange={(open) => setFolded(!open)}
            asChild
          >
            <section
              id={popupId}
              aria-label={title}
              className="absolute inset-x-3 bottom-16 z-20 mx-auto flex max-h-[min(50dvh,30rem)] max-w-md flex-col overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-lg sm:left-auto sm:right-4 sm:mx-0 sm:w-96"
            >
              <div className="flex min-w-0 shrink-0 items-center gap-1 py-1 pl-1 pr-1">
                <CollapsibleTrigger
                  aria-controls={`${popupId}-body`}
                  className={cn(
                    "flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md px-1 py-1 text-left hover:bg-state-hover max-md:min-h-11 pointer-coarse:min-h-11",
                    FOCUS_RING,
                  )}
                >
                  <Icon
                    name="ChevronDown"
                    aria-hidden
                    className={cn(
                      "size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                      folded && "-rotate-90",
                    )}
                  />
                  <h4 className="m-0 min-w-0 truncate text-sm font-medium leading-5" title={title}>
                    {title}
                  </h4>
                </CollapsibleTrigger>
                <IconButton
                  label={`Close ${title}`}
                  onClick={() => setSelected(null)}
                  className="size-7 max-md:size-11 pointer-coarse:size-11 [&_[data-icon-root]]:size-4"
                >
                  <Icon name="X" aria-hidden />
                </IconButton>
              </div>
              <CollapsibleContent
                id={`${popupId}-body`}
                className="min-h-0 select-text overflow-y-auto overscroll-contain px-3 pb-3"
              >
                <DetailBody detail={detail} />
              </CollapsibleContent>
            </section>
          </Collapsible>
        )}
      </div>
    </FullScreen>
  );
}
