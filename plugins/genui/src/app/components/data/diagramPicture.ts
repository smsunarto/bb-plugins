// A drawn diagram as a PNG, for Annotate: the annotator draws on pixels and
// refuses SVG. The whole drawing at its own size, however the viewer is zoomed.
import type { Size } from "../../../core/components/evidence/compare";
import { sketchFontCss } from "../../block/sketchFont";

const SVG = "http://www.w3.org/2000/svg";
/** Empty space around the drawing, in its own units, so marks fit at its edges. */
const MARGIN = 24;
/** Pixels per unit, kept under iOS's canvas limit (16.7 million pixels). */
const MAX_SCALE = 2;
const MAX_PIXELS = 16_000_000;

/**
 * Mermaid's labels are HTML inside `foreignObject`, which makes WebKit refuse
 * to read the canvas back. This replaces the one in `copy` with SVG text, each
 * word where the drawn `label` has it.
 */
function flattenLabel(
  label: SVGForeignObjectElement,
  copy: Element,
  ruler: CanvasRenderingContext2D,
): void {
  const group = document.createElementNS(SVG, "g");
  const box = label.getBoundingClientRect();
  const width = label.width.baseVal.value;
  const scale = box.width / width;
  if (width > 0 && scale > 0) {
    const place = (rect: DOMRect) => ({
      x: label.x.baseVal.value + (rect.left - box.left) / scale,
      y: label.y.baseVal.value + (rect.top - box.top) / scale,
      width: rect.width / scale,
      height: rect.height / scale,
    });
    // An edge's label covers the line it sits on.
    for (const element of label.querySelectorAll("*")) {
      const { backgroundColor } = getComputedStyle(element);
      if (backgroundColor === "transparent" || backgroundColor === "rgba(0, 0, 0, 0)") continue;
      const backing = document.createElementNS(SVG, "rect");
      for (const [name, value] of Object.entries(place(element.getBoundingClientRect())))
        backing.setAttribute(name, String(value));
      backing.style.fill = backgroundColor;
      backing.style.stroke = "none";
      // Mermaid half-fades the rects of its own edge labels.
      backing.style.opacity = "1";
      group.append(backing);
    }
    const texts = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
      const parent = node.parentElement;
      if (parent === null) continue;
      const { color, fontFamily, fontSize, fontStyle, fontWeight } = getComputedStyle(parent);
      ruler.font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`;
      const { fontBoundingBoxAscent: ascent, fontBoundingBoxDescent: descent } =
        ruler.measureText("x");
      for (const word of (node.textContent ?? "").matchAll(/\S+/g)) {
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        const at = place(range.getBoundingClientRect());
        const text = document.createElementNS(SVG, "text");
        text.textContent = word[0];
        text.setAttribute("x", String(at.x));
        text.setAttribute("y", String(at.y + (at.height - ascent - descent) / 2 + ascent));
        // Inline: Mermaid's own sheet centres and colours every text in the drawing.
        Object.assign(text.style, {
          fill: color,
          stroke: "none",
          textAnchor: "start",
          dominantBaseline: "alphabetic",
          fontFamily,
          fontSize,
          fontStyle,
          fontWeight,
        });
        group.append(text);
      }
    }
  }
  copy.replaceWith(group);
}

/** `svg` (on the page, `size` in its own units) as a PNG data URL on `background`, and where on screen that picture is. */
export async function diagramPicture(svg: SVGSVGElement, size: Size, background: string) {
  const drawn = svg.getBoundingClientRect();
  if (!(size.width > 0 && size.height > 0 && drawn.width > 0)) throw new Error("it has no size");
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("no canvas");
  const copy = svg.cloneNode(true) as SVGSVGElement;
  copy.removeAttribute("style");
  copy.setAttribute("width", String(size.width));
  copy.setAttribute("height", String(size.height));
  const labels = svg.querySelectorAll("foreignObject");
  copy
    .querySelectorAll("foreignObject")
    .forEach((label, index) => flattenLabel(labels[index]!, label, context));
  const fonts = document.createElementNS(SVG, "style");
  fonts.textContent = sketchFontCss();
  copy.prepend(fonts);

  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
  await image.decode();
  const width = size.width + 2 * MARGIN;
  const height = size.height + 2 * MARGIN;
  const scale = Math.min(MAX_SCALE, Math.sqrt(MAX_PIXELS / (width * height)));
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  context.fillStyle = background;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, MARGIN * scale, MARGIN * scale, size.width * scale, size.height * scale);
  const margin = (MARGIN * drawn.width) / size.width;
  const picture = {
    src: canvas.toDataURL("image/png"),
    size: { width: canvas.width, height: canvas.height },
  };
  // iOS keeps a canvas's pixels until it is collected, and allows only so many.
  canvas.width = 0;
  canvas.height = 0;
  return {
    ...picture,
    from: {
      x: drawn.x - margin,
      y: drawn.y - margin,
      width: drawn.width + 2 * margin,
      height: drawn.height + 2 * margin,
    },
  };
}
