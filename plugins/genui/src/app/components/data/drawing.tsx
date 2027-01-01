// Diagram: a drawing that opens into the viewer in diagram.tsx.
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { holdSideways } from "@bb-plugins/ui/sideways-scroll";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { GalleryDrawingHeight } from "../../block/runtime";
import { useSketchFont } from "../../block/sketchFont";
import { useBackdropColor, useDarkTheme } from "../../block/theme";
import { text, type Props } from "../../block/values";
import { ErrorLine, Prose } from "../content/display";
import { parseDetails } from "../content/explain-logic";
import { Loading } from "../kit/loading";
import { usePanZoom } from "../media/viewer";
import { DIAGRAM_SVG, DiagramDetails, DiagramViewer } from "./diagram";
import { sketchMermaid } from "./sketch";

/**
 * BB's diagram block, stripped to the drawing: no border, background or
 * padding, and its toolbar (source, zoom, copy) a quiet row of icons at the
 * top right, without the "MERMAID" label. Floating it over the drawing would
 * cover nodes in wide diagrams. The source takes `holdSideways` by its
 * keyframes, which have the class's name. Styled by structure (block > toolbar, body >
 * the SVG's frame), so if BB's markup changes the block simply keeps its own
 * frame. A pinched drawing is zoomed inside its own box: the body clips it.
 */
const DRAWING_CSS = `
.genui-drawing>div{--genui-drawing-tools:1.75rem;margin:0;border:0;border-radius:0;background:transparent}
.genui-drawing>div>pre{max-height:calc(var(--genui-drawing-height,min(24rem,55dvh)) - var(--genui-drawing-tools));overflow:auto;scrollbar-width:none}
@supports (animation-timeline:scroll()){.genui-drawing>div>pre{--bb-hold-sideways:${holdSideways};animation:${holdSideways} linear both;animation-timeline:scroll(self inline)}}
.genui-drawing>div>pre::-webkit-scrollbar{display:none}
.genui-drawing>div>div:first-child{justify-content:flex-end;padding:0;opacity:.7;transition:opacity 150ms}
@media (hover:hover) and (pointer:fine){.genui-drawing:hover>div>div:first-child{opacity:1}}
.genui-drawing>div>div:first-child:focus-within{opacity:1}
@media (width < 48rem),(pointer:coarse){
  .genui-drawing>div{--genui-drawing-tools:max(44px,1.75rem)}
  .genui-drawing>div>div:first-child{min-height:44px;opacity:1}
  .genui-drawing>div>div:first-child button{min-width:44px;min-height:44px;touch-action:manipulation}
}
.genui-drawing>div>div:first-child>span{display:none}
.genui-drawing>div>div:last-child{padding:0;overflow:hidden}
.genui-drawing>div>div:last-child>div{transform-origin:0 0}
@media (prefers-reduced-motion:reduce){.genui-drawing>div>div:first-child{transition:none}}
`;

/**
 * BB's open button in the diagram's toolbar. Its dialog's pinch listeners
 * attach before the dialog mounts, so on a touch screen it only pans; the
 * diagram opens in DiagramViewer instead. Matched by label: if BB renames
 * it, BB's own dialog simply opens again.
 */
const OPEN_BUTTON = 'button[aria-label="Open Mermaid diagram"]';

/**
 * Each drawing's last height, by theme, width and source, kept across reloads
 * (a page opens a thread's old diagrams for the first time too); bounded.
 */
const HEIGHTS_STORAGE = "bb.genui.drawnHeights";

const MAX_DRAWN_HEIGHTS = 300;

const DRAWN_HEIGHTS: Map<string, number> = (() => {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(HEIGHTS_STORAGE) ?? "[]");
    return new Map(Array.isArray(stored) ? (stored as [string, number][]) : []);
  } catch {
    return new Map();
  }
})();

function rememberHeight(key: string, height: number): void {
  if (DRAWN_HEIGHTS.get(key) === height) return;
  DRAWN_HEIGHTS.delete(key);
  DRAWN_HEIGHTS.set(key, height);
  if (DRAWN_HEIGHTS.size > MAX_DRAWN_HEIGHTS)
    DRAWN_HEIGHTS.delete(DRAWN_HEIGHTS.keys().next().value!);
  try {
    localStorage.setItem(HEIGHTS_STORAGE, JSON.stringify([...DRAWN_HEIGHTS]));
  } catch {
    // Storage full or unavailable: heights hold within this page only.
  }
}

/** FNV-1a: a short stable key for a diagram's source. */
function hash(text: string): string {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index++)
    value = Math.imul(value ^ text.charCodeAt(index), 0x01000193);
  return (value >>> 0).toString(36);
}

/** Holds a drawing's place until its font and BB's Markdown are in. */
const DRAWING = <Loading label="Drawing diagram" className="h-40 rounded-lg" />;

/**
 * Mermaid draws asynchronously, after the row holding the diagram is laid
 * out, and BB draws it only once it comes within 256 px of the screen. Until
 * the drawing is there, the box holds exactly the height it had last time at
 * this width, so the conversation doesn't move under the reader. A diagram
 * never drawn here keeps the tallest of its placeholders (the font loading,
 * then BB's "Rendering diagram..."), so it moves once, when it draws.
 */
export function useDrawnHeight(
  element: RefObject<HTMLDivElement | null>,
  dark: boolean,
  source: string,
): void {
  const firstVisitHeight = useContext(GalleryDrawingHeight);
  useLayoutEffect(() => {
    const box = element.current;
    if (box === null) return;
    // Wide diagrams scale to the width, so their height depends on it.
    const key = `${dark ? "d" : "l"}:${Math.round(box.clientWidth / 40)}:${hash(source)}`;
    const drawn = () => box.querySelector("svg[aria-roledescription]") !== null;
    // Drawn, or BB showing the source instead (its toggle, or a diagram it couldn't draw).
    const settled = () => drawn() || box.querySelector("pre") !== null;
    const reserved = DRAWN_HEIGHTS.get(key) ?? firstVisitHeight;
    let holding = !settled();
    if (holding && reserved !== undefined) {
      // oxlint-disable-next-line react/immutability -- a DOM element, sized outside React while Mermaid draws
      box.style.height = `${reserved}px`;
      box.style.overflow = "clip";
      // If BB falls back to a source listing, scroll the listing within
      // this height. An explicit source toggle after a draw gets more room.
      box.style.setProperty("--genui-drawing-height", `${reserved}px`);
    } else if (holding) {
      box.style.minHeight = `${box.offsetHeight}px`;
    }
    const release = () => {
      holding = false;
      box.style.height = "";
      box.style.minHeight = "";
      box.style.overflow = "";
    };
    const observer = new ResizeObserver(() => {
      // A placeholder taller than the last one raises the floor.
      if (holding && reserved === undefined) box.style.minHeight = `${box.offsetHeight}px`;
      if (!holding && drawn()) rememberHeight(key, box.offsetHeight);
    });
    // A box held at a fixed height doesn't resize as its content changes: watch the content.
    // Releasing writes styles; the drawn height is read a frame later, after
    // the browser's own layout, never forced inside the mutation callback.
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      if (drawn()) rememberHeight(key, box.offsetHeight);
    };
    const content = new MutationObserver(() => {
      if (drawn()) box.style.removeProperty("--genui-drawing-height");
      if (!holding || !settled()) return;
      release();
      if (frame === null) frame = requestAnimationFrame(measure);
    });
    observer.observe(box);
    content.observe(box, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      content.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      box.style.removeProperty("--genui-drawing-height");
      release();
    };
  }, [element, dark, source, firstVisitHeight]);
}

/**
 * A Mermaid diagram, drawn by BB's chat markdown exactly like a ```mermaid
 * fence in a reply (source toggle and copy included), in the Excalidraw
 * style (sketch.ts): hand-drawn strokes in Excalifont, in its dark palette
 * under BB's dark theme. It has no frame or canvas of its own: it is drawn on
 * whatever it sits in, and edge labels take that colour. Nodes named in
 * `details` open their detail under the diagram (diagram.tsx). A pinch or
 * ⌘/Ctrl + scroll zooms it in place; BB's open button shows it full screen
 * in DiagramViewer.
 */
export function Diagram({ props }: { props: Props }) {
  const fontReady = useSketchFont();
  const dark = useDarkTheme();
  const host = useRef<HTMLDivElement>(null);
  const drawing = useRef<HTMLDivElement>(null);
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  const attach = useCallback((element: HTMLDivElement | null) => {
    drawing.current = element;
    setSurface(element);
  }, []);
  const [full, setFull] = useState<{
    readonly markup: string;
    readonly size: { width: number; height: number };
  } | null>(null);
  const backdrop = useBackdropColor(host, dark);
  const source = text(props.mermaid).trim();
  useDrawnHeight(drawing, dark, source);
  // The SVG's frame in BB's block is what zooms; its parent, the block's body, is the pane.
  const frameOf = () => surface?.querySelector(DIAGRAM_SVG)?.parentElement ?? null;
  const zoom = usePanZoom(surface, {
    measure: () => {
      const frame = frameOf();
      const body = frame?.parentElement;
      if (!(frame instanceof HTMLElement) || !body) return null;
      const rect = body.getBoundingClientRect();
      const size = { width: frame.offsetWidth, height: frame.offsetHeight };
      return {
        left: rect.left + body.clientLeft,
        top: rect.top + body.clientTop,
        pane: size,
        content: size,
      };
    },
    draw: (placed, view) => {
      const frame = frameOf();
      if (frame instanceof HTMLElement)
        frame.style.transform =
          view.zoom > 1 ? `translate(${placed.x}px, ${placed.y}px) scale(${placed.scale})` : "";
    },
    plainWheel: false,
    doubleTap: false,
  });
  const { redraw } = zoom;
  // BB's Markdown can replace the drawn block when its row renders again (a layout change,
  // a panel opening), dropping the transform set on the old frame; draw the view again on
  // the new one, so a zoomed diagram stays zoomed and keeps panning.
  useEffect(() => {
    if (surface === null) return;
    const observer = new MutationObserver(() => redraw());
    observer.observe(surface, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [surface, redraw]);
  if (source === "") return <ErrorLine message="This diagram has no Mermaid source" />;
  const details = parseDetails(props.details);
  // A fence longer than any backtick run in the source keeps it one block.
  const longestRun = Math.max(0, ...Array.from(source.matchAll(/`+/g), (match) => match[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));

  const openFull = (event: MouseEvent) => {
    const svg = drawing.current?.querySelector<SVGSVGElement>(DIAGRAM_SVG);
    if (!(event.target instanceof Element) || event.target.closest(OPEN_BUTTON) === null || !svg)
      return;
    event.preventDefault();
    event.stopPropagation();
    const box = svg.viewBox.baseVal;
    const rect = svg.getBoundingClientRect();
    setFull({
      markup: svg.outerHTML,
      size:
        box !== null && box.width > 0 && box.height > 0
          ? { width: box.width, height: box.height }
          : { width: rect.width, height: rect.height },
    });
  };

  // Mermaid measures text as it lays out, so the font comes first.
  const diagram = (
    <div
      ref={attach}
      onClickCapture={openFull}
      // At its fitted size one finger scrolls the thread; zoomed in, it pans the drawing.
      style={{ touchAction: zoom.zoomed ? "none" : "pan-x pan-y" }}
      className="relative min-w-0"
    >
      {fontReady && backdrop !== null ? (
        <Prose
          content={`${fence}mermaid\n${sketchMermaid(source, dark, backdrop)}\n${fence}`}
          className="genui-drawing min-w-0 text-sm"
          // workaround:genui/lazy-markdown-height begin
          placeholder={DRAWING}
          // workaround:genui/lazy-markdown-height end
        />
      ) : (
        DRAWING
      )}
      {zoom.zoomed ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={zoom.reset}
          className="absolute left-0 top-0 h-7 gap-1 px-2 font-normal [&_[data-icon-root]]:size-3.5"
        >
          <Icon name="RotateCcw" aria-hidden />
          Reset zoom
        </Button>
      ) : null}
    </div>
  );
  return (
    <div ref={host} className="flex min-w-0 flex-col gap-2">
      <style href="genui-drawing" precedence="default">
        {DRAWING_CSS}
      </style>
      {details === null || details.length === 0 ? (
        diagram
      ) : (
        <DiagramDetails details={details}>{diagram}</DiagramDetails>
      )}
      {details === null ? (
        <ErrorLine message="Diagram details need an object of {nodeId: text or components}" />
      ) : null}
      {full === null ? null : (
        <DiagramViewer
          markup={full.markup}
          size={full.size}
          source={source}
          details={details}
          onClose={() => {
            // Gone first: while it is open, the viewer keeps focus inside itself.
            flushSync(() => setFull(null));
            drawing.current?.querySelector<HTMLElement>(OPEN_BUTTON)?.focus();
          }}
        />
      )}
    </div>
  );
}
